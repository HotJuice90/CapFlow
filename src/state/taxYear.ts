import type { Asset, CurrencyCode, FinancialInstrument, Organization, TaxYearRecord } from '@/domain/types';
import {
  addDays, AGENT_REGIME_FROM, bankWithheld, DEPOSIT_TAX_EXEMPT_YEARS, FLAT_RATE, interestTax, isAgentYear, isPlatformTaxed,
  marginalRate, ndflRatesBetween, otherIncomeOf, paidIncomeSeries, parseLocal, type TaxYearsContext,
} from '@/calc';
import type { AppData } from '@/storage/types';
import { isLimitEstimated, taxFreeLimitForYear } from '@/rates/keyRate';
import { buildHistoryItems, crossRate, effectiveRate, startOfDay } from './base';

/**
 * Налог календарного года — ЕДИНСТВЕННЫЙ источник чисел с 2027 года: главная,
 * аналитика, календарь, карточка и история берут их отсюда, своей арифметики на
 * экранах нет.
 *
 * Правила с 2027: банк удерживает налог сам, но видит только свои выплаты и
 * вычитает лимит целиком; ФНС складывает все банки, вычитает лимит один раз и
 * присылает доплату. Удержанное не бывает больше итогового налога: банк берёт не
 * больше итоговой ставки и вычитает полный лимит, поэтому переплаты тут нет.
 *
 * Годы до 2026 включительно — прежний расчёт: ставка и лимит из настроек, весь
 * налог платит сам человек, банки не удерживают.
 *
 * Доход относится к году по дню ВЫПЛАТЫ (paidIncomeSeries), а не начисления.
 */

/** Нарастающий итог года на дату; суммы в основной валюте. */
export interface TaxPoint {
  /** Проценты, выплаченные с 1 января, — без площадок. */
  paid: number;
  limit: number;
  /** Облагаемая часть: max(0, paid − limit). */
  base: number;
  /** Итоговый налог, как его посчитает ФНС. */
  tax: number;
  /** Из него удержали банки. */
  withheld: number;
  /** Доплатить самому: tax − withheld. */
  toPay: number;
  /** ЦФА, брокерские продукты и купоны: плоско со всего дохода, без лимита. */
  platform: { income: number; tax: number };
  /** Банки (без площадок). */
  byOrg: Map<string, { paid: number; withheld: number }>;
  /** Все активы. Суммы банковских строк сходятся с withheld и toPay, строк
   *  площадок — с platform.tax. */
  byAsset: Map<string, { paid: number; withheld: number; toPay: number; platform: boolean }>;
}

export interface TaxYear {
  year: number;
  /** Режим 2027+: налог удерживают банки. */
  agent: boolean;
  /** Доход кроме процентов, ₽. */
  otherIncome: number;
  /** Ставки, под которые попадают проценты года, %. */
  rates: number[];
  /** Лимит ещё может измениться. */
  limitEstimated: boolean;
  /** По сегодня. */
  fact: TaxPoint;
  /** Весь год, для текущего и будущего — с прогнозом. */
  full: TaxPoint;
  /** Срок доплаты, ISO. */
  dueDate: string;
}

/** Последний год старых правил: ставка и лимит из настроек относятся к нему. */
const SETTINGS_YEAR = 2026;

function frozenRecord(data: AppData, year: number, now: Date): TaxYearRecord | undefined {
  if (year >= now.getFullYear()) return undefined;
  return data.taxYearRecords.find((r) => r.year === year && r.frozen);
}

/** Что запомнить, когда год закончился (см. TaxYearRecord.frozen). */
export function frozenYearParams(data: AppData): NonNullable<TaxYearRecord['frozen']> {
  const codes = Object.keys({ ...data.rates, ...data.manualRates }) as CurrencyCode[];
  return {
    otherIncome: otherIncomeOf(data.params),
    rates: Object.fromEntries(codes.map((c) => [c, effectiveRate(data, c)])),
  };
}

const frozenDataCache = new WeakMap<AppData, Map<number, AppData>>();

/** Данные с курсами, запомненными за закрытый год. Нечего подставлять — тот же объект. */
export function dataForYear(data: AppData, year: number, now: Date = new Date()): AppData {
  const rates = frozenRecord(data, year, now)?.frozen?.rates;
  if (!rates) return data;
  let byYear = frozenDataCache.get(data);
  if (!byYear) frozenDataCache.set(data, (byYear = new Map()));
  let hit = byYear.get(year);
  if (!hit) byYear.set(year, (hit = { ...data, rates: { ...data.rates, ...rates }, manualRates: {} }));
  return hit;
}

/** Необлагаемый лимит года в основной валюте. */
export function taxFreeLimitOf(data: AppData, year: number, now: Date = new Date()): number {
  if (isAgentYear(year)) {
    // Закрытый год: ставка, по которой его зафиксировали.
    const keyRate = frozenRecord(data, year, now)?.keyRateUsed;
    const rub = keyRate !== undefined ? keyRate * 10_000 : taxFreeLimitForYear(data.keyRateHistory, year);
    return rub / effectiveRate(data, data.settings.defaultCurrency);
  }
  // Лимит, вписанный руками, относится к 2026 году и после Нового года остаётся за ним.
  const manual = data.params.taxFreeLimitManual && year === SETTINGS_YEAR;
  const rub = !manual && year < now.getFullYear()
    ? taxFreeLimitForYear(data.keyRateHistory, year)
    : data.params.taxFreeLimit;
  return rub / effectiveRate(data, data.settings.defaultCurrency);
}

function otherIncomeIn(data: AppData, year: number, now: Date): number {
  if (!isAgentYear(year)) return 0;
  return frozenRecord(data, year, now)?.frozen?.otherIncome ?? otherIncomeOf(data.params);
}

/** Ставка для плоской оценки налога с одной выплаты, %. */
export function flatTaxRate(data: AppData, asset: Asset, instrument: FinancialInstrument, year: number): number {
  if (!isAgentYear(year)) return data.params.taxRate;
  return isPlatformTaxed(asset, instrument, year) ? FLAT_RATE : marginalRate(otherIncomeOf(data.params));
}

/** Настройки налога с лимитом текущего года, переведённым в валюту `currency`. */
export function taxParamsIn(data: AppData, currency: CurrencyCode, now: Date = new Date()): AppData['params'] {
  const limit = taxFreeLimitOf(data, now.getFullYear(), now) * crossRate(data, data.settings.defaultCurrency, currency);
  return { ...data.params, taxFreeLimit: limit };
}

/**
 * Налог, который банк удержит с выплат актива за день `date`, в валюте актива.
 * Банк считает нарастающим итогом с 1 января: пока его лимит не выбран — ноль.
 * Площадка удерживает плоско. До 2027 года — плоская оценка, как раньше.
 */
export function payoutTax(
  data: AppData, asset: Asset, instrument: FinancialInstrument, date: string, amount: number, now: Date = new Date(),
): number {
  const year = parseInt(date.slice(0, 4), 10);
  if (!isAgentYear(year) || isPlatformTaxed(asset, instrument, year)) {
    return (amount * flatTaxRate(data, asset, instrument, year)) / 100;
  }
  const [before, after] = taxCurve(data, year, [date, addDays(date, 1)], now);
  const org = (p: TaxPoint) => p.byOrg.get(instrument.organizationId) ?? { paid: 0, withheld: 0 };
  const paid = org(after).paid - org(before).paid;
  return paid > 0 ? amount * Math.min(1, (org(after).withheld - org(before).withheld) / paid) : 0;
}

/**
 * Лимиты и ставки по годам для calculate. С 2027 года лимит рублёвый, а движок
 * считает в валюте актива, поэтому и лимит, и занятое другими активами переводим.
 */
export function taxContextFor(
  data: AppData,
  asset: Asset,
  now: Date,
  limitUsedByYear?: Record<number, number>,
  limitUsedNow = 0,
): TaxYearsContext {
  const nowYear = now.getFullYear();
  const baseToAsset = effectiveRate(data, data.settings.defaultCurrency) / effectiveRate(data, asset.currency);
  const from = parseInt(asset.openDate.slice(0, 4), 10);
  const to = Math.max(nowYear, asset.endDate ? parseInt(asset.endDate.slice(0, 4), 10) : nowYear);
  const limitForYear: Record<number, number> = {};
  const rateForYear: Record<number, number> = {};
  const used: Record<number, number> = { ...limitUsedByYear };
  const estimatedYears: number[] = [];
  for (let y = from; y <= to; y++) {
    if (isAgentYear(y)) {
      limitForYear[y] = taxFreeLimitOf(data, y, now) * baseToAsset;
      rateForYear[y] = marginalRate(otherIncomeIn(data, y, now));
      used[y] = (limitUsedByYear?.[y] ?? (y === nowYear ? limitUsedNow : 0)) * baseToAsset;
      if (isLimitEstimated(y, now)) estimatedYears.push(y);
    } else if (y < nowYear) {
      limitForYear[y] = taxFreeLimitOf(data, y, now) * baseToAsset;
    }
  }
  return { limitUsedByYear: used, limitForYear, rateForYear, estimatedYears };
}

/**
 * Нарастающий итог года на каждую из дат: учтены выплаты СТРОГО раньше даты
 * (как в paidIncomeSeries), конец года — 1 января следующего. Даты внутри года.
 */
export function taxCurve(source: AppData, year: number, edges: (string | Date)[], now: Date = new Date()): TaxPoint[] {
  const data = dataForYear(source, year, now);
  const agent = isAgentYear(year);
  const yearStart = new Date(year, 0, 1);
  const yearEnd = new Date(year + 1, 0, 1);
  // Считаем в рублях, наружу отдаём в основной валюте.
  const toBase = 1 / effectiveRate(data, data.settings.defaultCurrency);
  const limit = taxFreeLimitOf(data, year, now) / toBase;
  const otherIncome = otherIncomeIn(data, year, now);
  const oldRate = data.params.taxRate / 100;

  const lines = buildHistoryItems(data, now).items
    .filter((it) => it.openDate < yearEnd && !(it.closedAt && it.closedAt < yearStart))
    .map(({ asset, instrument, closedAt }) => {
      const [start, ...paid] = paidIncomeSeries(asset, instrument, [yearStart, ...edges], closedAt ?? undefined);
      const rub = effectiveRate(data, asset.currency);
      return {
        id: asset.id,
        orgId: instrument.organizationId,
        platform: isPlatformTaxed(asset, instrument, year),
        paid: paid.map((p) => Math.max(0, p - start) * rub),
      };
    });

  return edges.map((_, k) => {
    let paid = 0;
    let platformIncome = 0;
    const paidByOrg = new Map<string, number>();
    for (const line of lines) {
      if (line.platform) {
        platformIncome += line.paid[k];
        continue;
      }
      paid += line.paid[k];
      paidByOrg.set(line.orgId, (paidByOrg.get(line.orgId) ?? 0) + line.paid[k]);
    }

    let tax: number;
    if (agent) tax = interestTax(paid, limit, otherIncome);
    else tax = DEPOSIT_TAX_EXEMPT_YEARS.has(year) ? 0 : Math.max(0, paid - limit) * oldRate;

    let withheld = 0;
    const byOrg: TaxPoint['byOrg'] = new Map();
    for (const [orgId, sum] of paidByOrg) {
      const own = bankWithheld(year, sum, limit);
      withheld += own;
      byOrg.set(orgId, { paid: sum * toBase, withheld: own * toBase });
    }
    // max — только от погрешности плавающей точки.
    const toPay = Math.max(0, tax - withheld);
    const platformRate = agent ? FLAT_RATE / 100 : oldRate;

    // Удержание банка и доплату делим между активами по доле в выплатах.
    const byAsset: TaxPoint['byAsset'] = new Map();
    for (const line of lines) {
      const own = line.paid[k];
      if (line.platform) {
        byAsset.set(line.id, { paid: own * toBase, withheld: own * platformRate * toBase, toPay: 0, platform: true });
        continue;
      }
      const orgPaid = paidByOrg.get(line.orgId)!;
      byAsset.set(line.id, {
        paid: own * toBase,
        withheld: orgPaid > 0 ? (own / orgPaid) * byOrg.get(line.orgId)!.withheld : 0,
        toPay: paid > 0 ? (own / paid) * toPay * toBase : 0,
        platform: false,
      });
    }

    return {
      paid: paid * toBase,
      limit: limit * toBase,
      base: Math.max(0, paid - limit) * toBase,
      tax: tax * toBase,
      withheld: withheld * toBase,
      toPay: toPay * toBase,
      platform: { income: platformIncome * toBase, tax: platformIncome * platformRate * toBase },
      byOrg,
      byAsset,
    };
  });
}

const taxYearCache = new WeakMap<AppData, Map<string, TaxYear>>();

/** Налог года целиком: факт по сегодня и весь год. Кэш — на объект данных и день. */
export function taxYear(data: AppData, year: number, now: Date = new Date()): TaxYear {
  const key = `${year}|${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
  let byKey = taxYearCache.get(data);
  if (!byKey) taxYearCache.set(data, (byKey = new Map()));
  const hit = byKey.get(key);
  if (hit) return hit;

  const nowYear = now.getFullYear();
  const yearEnd = new Date(year + 1, 0, 1);
  const factEdge = year < nowYear ? yearEnd : year > nowYear ? new Date(year, 0, 1) : now;
  const [fact, full] = taxCurve(data, year, [factEdge, yearEnd], now);
  const agent = isAgentYear(year);
  const otherIncome = otherIncomeIn(data, year, now);
  const baseRub = full.base * effectiveRate(dataForYear(data, year, now), data.settings.defaultCurrency);
  const built: TaxYear = {
    year,
    agent,
    otherIncome,
    rates: agent ? ndflRatesBetween(otherIncome, otherIncome + baseRub) : [data.params.taxRate],
    limitEstimated: isLimitEstimated(year, now),
    fact,
    full,
    dueDate: `${year + 1}-12-01`,
  };
  byKey.set(key, built);
  return built;
}

export interface BankTaxRow {
  id: string;
  name: string;
  org?: Organization;
  paid: number;
  withheld: number;
}

/** Кто сколько выплатил и удержал, по убыванию выплат. `withPlatforms` добавляет
 *  к банкам площадки с ЦФА и купонами. */
export function bankTaxRows(data: AppData, point: TaxPoint, withPlatforms = false): BankTaxRow[] {
  const sums = new Map([...point.byOrg].map(([id, v]) => [id, { ...v }]));
  if (withPlatforms) {
    const orgOf = new Map(data.instruments.map((i) => [i.id, i.organizationId]));
    for (const asset of data.assets) {
      const row = point.byAsset.get(asset.id);
      const orgId = orgOf.get(asset.instrumentId);
      if (!row?.platform || !orgId) continue;
      const sum = sums.get(orgId) ?? { paid: 0, withheld: 0 };
      sums.set(orgId, { paid: sum.paid + row.paid, withheld: sum.withheld + row.withheld });
    }
  }
  const orgs = new Map(data.organizations.map((o) => [o.id, o]));
  return [...sums]
    .filter(([, v]) => v.paid >= 0.5)
    .map(([id, v]) => ({ id, name: orgs.get(id)?.name ?? 'Удалённая площадка', org: orgs.get(id), ...v }))
    .sort((a, b) => b.paid - a.paid);
}

export interface AssetTaxRow {
  year: number;
  /** В валюте актива. */
  withheld: number;
  toPay: number;
  platform: boolean;
  /** Выплат в этом году больше не будет — это уже факт. */
  done: boolean;
  limitEstimated: boolean;
}

/**
 * Налог актива по годам выплат, с 2027 года. У срочного и закрытого — все годы
 * целиком, у бессрочного — только текущий и только по сегодня.
 */
export function assetTaxRows(
  data: AppData,
  asset: Asset,
  instrument: FinancialInstrument,
  closedIso?: string,
  now: Date = new Date(),
): AssetTaxRow[] {
  const nowYear = now.getFullYear();
  const lastIso = closedIso ?? asset.endDate;
  const from = lastIso ? AGENT_REGIME_FROM : nowYear;
  const to = lastIso ? parseInt(lastIso.slice(0, 4), 10) : nowYear;
  const toAsset = crossRate(data, data.settings.defaultCurrency, asset.currency);
  const rows: AssetTaxRow[] = [];
  for (let year = from; year <= to; year++) {
    if (!isAgentYear(year)) continue;
    const ty = taxYear(data, year, now);
    const row = (lastIso ? ty.full : ty.fact).byAsset.get(asset.id);
    if (lastIso && !(row && row.paid >= 0.5)) continue;
    rows.push({
      year,
      withheld: (row?.withheld ?? 0) * toAsset,
      toPay: (row?.toPay ?? 0) * toAsset,
      platform: isPlatformTaxed(asset, instrument, year),
      done: !!closedIso || !lastIso || year < nowYear || parseLocal(lastIso) < startOfDay(now),
      limitEstimated: ty.limitEstimated,
    });
  }
  return rows;
}

/**
 * Насколько вырастет налог, если добавить (или заменить) актив: налог года с ним
 * минус налог без него, по всем годам выплат. Так учтены и занятый лимит, и
 * ступень. У бессрочного — за текущий год. Суммы в валюте актива.
 */
export function taxImpact(
  data: AppData,
  draft: Asset,
  instrument: FinancialInstrument,
  now: Date = new Date(),
): { tax: number; paid: number } {
  const without: AppData = { ...data, assets: data.assets.filter((a) => a.id !== draft.id) };
  const withDraft: AppData = {
    ...without,
    instruments: [...data.instruments.filter((i) => i.id !== instrument.id), instrument],
    assets: [...without.assets, draft],
  };
  const from = draft.endDate ? parseInt(draft.openDate.slice(0, 4), 10) : now.getFullYear();
  const to = draft.endDate ? parseInt(draft.endDate.slice(0, 4), 10) : now.getFullYear();
  let tax = 0;
  let paid = 0;
  for (let year = from; year <= to; year++) {
    const a = taxYear(withDraft, year, now).full;
    const b = taxYear(without, year, now).full;
    tax += a.tax + a.platform.tax - b.tax - b.platform.tax;
    paid += a.byAsset.get(draft.id)?.paid ?? 0;
  }
  const toAsset = crossRate(data, data.settings.defaultCurrency, draft.currency);
  return { tax: tax * toAsset, paid: paid * toAsset };
}
