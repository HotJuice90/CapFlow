import { localDay, validIis } from '@/domain/iis';
import type { AppData } from '@/storage/types';
import { DEFAULT_RATES, SCHEMA_VERSION } from '@/storage/types';
import { migrate } from '@/storage/migrate';

/**
 * Формат файла резервной копии и его разбор — без файловой системы, чтобы
 * гонять тестами. Файл = AppData как есть + служебные поля рядом. Данные лежат
 * на верхнем уровне намеренно: старые копии (до 0.9.103) читаются тем же кодом.
 */
export interface BackupExtras {
  /** когда сделана копия (ISO). У копий до 0.9.103 нет */
  exportedAt?: string;
  /** свои картинки площадок, base64 по id организации. В данных лежит только
   *  путь к файлу на телефоне, и на новом телефоне по нему ничего нет. */
  logoFiles?: Record<string, string>;
}

export interface ParsedBackup {
  data: AppData;
  exportedAt?: string;
  logoFiles: Record<string, string>;
}

export function serializeBackup(data: AppData, logoFiles: Record<string, string>, now: Date = new Date()): string {
  const file: AppData & BackupExtras = { ...data, exportedAt: now.toISOString(), logoFiles };
  return JSON.stringify(file, null, 2);
}

/** Дата в имени файла — местная: по UTC ночная копия в Москве получала вчерашнюю. */
export function backupFileName(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `capflow-backup-${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}.json`;
}

const NOT_BACKUP = 'Это не резервная копия CapFlow. Выберите файл, созданный через «Экспорт данных».';

type Rec = Record<string, unknown>;
type Check = (v: unknown) => boolean;

const isObj = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str: Check = (v) => typeof v === 'string' && v.length > 0;
const num: Check = (v) => typeof v === 'number' && Number.isFinite(v);
const date: Check = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v));
const currency: Check = (v) => typeof v === 'string' && Object.prototype.hasOwnProperty.call(DEFAULT_RATES, v);
const oneOf = (...allowed: string[]): Check => (v) => typeof v === 'string' && allowed.includes(v);
const opt = (check: Check): Check => (v) => v === undefined || v === null || check(v);
const listOf = (shape: Record<string, Check>): Check => (v) => Array.isArray(v) && v.every((r) => fits(r, shape));

function fits(v: unknown, shape: Record<string, Check>): boolean {
  return isObj(v) && Object.entries(shape).every(([key, check]) => check(v[key]));
}

/** Только поля, без которых экраны и расчёт падают или считают NaN. */
const ASSET: Record<string, Check> = {
  id: str, instrumentId: str, amount: num, rate: num, currency, openDate: date,
  endDate: opt(date), closedDate: opt(date), closedPayout: opt(num), status: oneOf('active', 'closed', 'archived'),
  balanceAdjustments: opt(listOf({ date, amount: num })),
  rateAdjustments: opt(listOf({ date, rate: num })),
  payouts: opt(listOf({ date, action: oneOf('keep', 'wallet') })),
};

const LISTS: { key: keyof AppData; label: string; shape: Record<string, Check> }[] = [
  { key: 'organizations', label: 'площадка', shape: { id: str, name: str, color: str } },
  {
    key: 'instruments', label: 'инструмент',
    shape: {
      id: str, organizationId: str, name: str,
      typeId: oneOf('deposit', 'savings', 'bond', 'dfa'), behavior: oneOf('term', 'perpetual'),
    },
  },
  { key: 'assets', label: 'актив', shape: ASSET },
  { key: 'snapshots', label: 'снимок закрытого актива', shape: { assetId: str, createdAt: date, derived: isObj, assetSnapshot: (v) => fits(v, ASSET) } },
  { key: 'goals', label: 'цель', shape: { id: str, title: str, targetAmount: num, currency, startDate: date, createdAt: date } },
  { key: 'freeCapitalEntries', label: 'движение свободных денег', shape: { id: str, date, amount: num, currency } },
  { key: 'taxYearRecords', label: 'налоговый год', shape: { year: num, taxableIncome: num, taxDue: num } },
  { key: 'keyRateHistory', label: 'ключевая ставка', shape: { date, rate: num } },
  { key: 'ratesHistory', label: 'курсы за день', shape: { date, rates: isObj } },
];

/**
 * Разбирает файл и доводит до текущей формы ДО того, как тронуты данные в
 * приложении. Битый файл обязан упасть здесь: если записать его в хранилище,
 * экраны падали бы на каждом запуске, и вернуть старое было бы уже нечем.
 */
export function parseBackup(text: string): ParsedBackup {
  let raw: unknown;
  try {
    // BOM в начале добавляют некоторые редакторы, JSON.parse на нём падает
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Файл повреждён или это не копия CapFlow. Выберите другой файл.');
  }
  if (!isObj(raw) || !Array.isArray(raw.assets) || !Array.isArray(raw.organizations) || !Array.isArray(raw.instruments)) {
    throw new Error(NOT_BACKUP);
  }
  if (typeof raw.schemaVersion === 'number' && raw.schemaVersion > SCHEMA_VERSION) {
    throw new Error('Копия сделана в более новой версии приложения. Обновите CapFlow и повторите попытку.');
  }
  if (raw.iis !== undefined && (!validIis(raw.iis) ||
    [...raw.iis.movements, ...raw.iis.valuations].some(e => e.date > localDay()))) {
    throw new Error('В копии повреждены данные ИИС-3. Проверьте даты и суммы.');
  }
  for (const { key, label, shape } of LISTS) {
    const list = raw[key];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) throw new Error(NOT_BACKUP);
    const bad = list.findIndex((r) => !fits(r, shape));
    if (bad >= 0) {
      const r: unknown = list[bad];
      const name = isObj(r) ? r.name ?? r.title : undefined;
      throw new Error(`В файле повреждена запись: ${label} ${typeof name === 'string' && name ? `«${name}»` : `№ ${bad + 1}`}. Данные в приложении не тронуты.`);
    }
  }

  const { exportedAt, logoFiles, ...rest } = raw as unknown as AppData & BackupExtras;
  if (rest.freeCapitalEntries?.some(e => e.iisRefundYear !== undefined && e.date > localDay())) {
    throw new Error('В копии указана будущая дата возврата НДФЛ по ИИС-3.');
  }
  return {
    // seededDemo: в копии уже есть свои данные, демо поверх них сеять нельзя
    data: { ...migrate(rest), seededDemo: true },
    exportedAt: date(exportedAt) ? exportedAt : undefined,
    logoFiles: isObj(logoFiles)
      ? Object.fromEntries(Object.entries(logoFiles).filter(([, v]) => str(v)))
      : {},
  };
}
