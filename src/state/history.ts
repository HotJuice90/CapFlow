import type { Asset, FinancialInstrument, Organization } from '@/domain/types';
import { accrualSeries, diffDays, parseLocal, payoutBoundaryDates } from '@/calc';
import { addDays } from '@/calc/dayCount';
import type { AppData } from '@/storage/types';
import { buildHistoryItems, convert, startOfDay, type HistoryItem } from './base';
import { assetYearIncomes, monthlyIncomeHistory, type MonthIncomeYear } from './selectors';
import { dataForYear, taxYear, type TaxPoint } from './taxYear';

/**
 * История по годам: сколько заработано за календарный год и какой инструмент
 * сколько принёс, включая закрытые.
 *
 * Доход — по НАЧИСЛЕНИЮ (как график месяцев), налог — по дате ВЫПЛАТЫ (как
 * taxYear). Поэтому «чистыми» есть только у года целиком: у строки доход и налог
 * могут относиться к разным процентам (вклад с выплатой в конце срока).
 */
export interface HistoryRow {
  asset: Asset;
  instrument: FinancialInstrument;
  /** Нет — площадку удалили, строка всё равно остаётся. */
  organization?: Organization;
  /** Начислено за год до налога, в основной валюте. */
  earned: number;
  /** Доля в доходе года, 0..1. */
  share: number;
  tax: number;
  /** Доход на вложенный рубль, % годовых: с учётом пополнений и снятий. */
  avgRate: number;
  /** Отрезок жизни внутри года, ISO, обе даты включительно. */
  from: string;
  to: string;
  closedInYear: boolean;
}

export interface HistoryYear {
  year: number;
  current: boolean;
  earned: number;
  tax: number;
  net: number;
  avgRate: number;
  netRate: number;
  /** Доплатить по уведомлению ФНС. У текущего года — если считать на сегодня. */
  toPay: number;
  dueDate: string;
  /** Весь год с прогнозом до 31 декабря — только у текущего. */
  forecast?: { earned: number; tax: number; net: number };
  months: MonthIncomeYear;
  /** По убыванию дохода. */
  rows: HistoryRow[];
}

/** Меньше полрубля — на экране это ноль. */
const NOTHING = 0.5;

const later = (a: string, b: string) => (a > b ? a : b);
const earlier = (a: string, b: string) => (a < b ? a : b);
const isoDay = (d: Date) => addDays(d, 0);

/** Годы от первого открытия до текущего без пропусков, новые сверху. */
export function historyYears(data: AppData, now: Date = new Date()): number[] {
  const { items, earliestOpen } = buildHistoryItems(data, now);
  if (items.length === 0) return [];
  const last = now.getFullYear();
  const first = Math.min(last, new Date(earliestOpen).getFullYear());
  return Array.from({ length: last - first + 1 }, (_, k) => last - k);
}

/** Год, с которого открывать экран: текущий, а в январе — прошлый, если он с доходом. */
export function defaultHistoryYear(data: AppData, now: Date = new Date()): number {
  const year = now.getFullYear();
  if (now.getMonth() > 0 || !historyYears(data, now).includes(year - 1)) return year;
  return historyYear(data, year - 1, now).earned >= NOTHING ? year - 1 : year;
}

interface BuiltRow extends HistoryRow {
  /** Сумма остатков по дням, рубле-дни — знаменатель средней ставки. */
  balanceDays: number;
}

function buildRow(
  data: AppData,
  { asset, instrument, openDate, closedAt }: HistoryItem,
  year: number,
  tax: TaxPoint,
  now: Date,
): BuiltRow {
  const jan1 = `${year}-01-01`;
  const nextJan1 = `${year + 1}-01-01`;
  const from = later(isoDay(openDate), jan1);
  // Конец исключающий: у полного года это 1 января следующего.
  let end = earlier(isoDay(now), nextJan1);
  if (closedAt) end = earlier(end, isoDay(closedAt));
  // После срока деньги лежат без дохода: в отрезок и среднюю ставку не входят.
  if (instrument.behavior === 'term' && asset.endDate) end = earlier(end, asset.endDate);

  let earned = 0;
  let balanceDays = 0;
  const days = diffDays(from, end);
  if (days > 0) {
    // Два отдельных прохода, а не один с двумя точками: лишняя точка выборки
    // меняет начисление на отрезке, который заканчивается исправлением остатка,
    // и строка разошлась бы с monthlyIncomeHistory.
    const accruedAt = (iso: string) => accrualSeries(asset, instrument, [iso])[0].accrued;
    earned = convert(accruedAt(end) - accruedAt(from), asset.currency, data);
    balanceDays = convert(sumBalanceByDay(asset, instrument, from, end), asset.currency, data);
  }

  const taxed = tax.byAsset.get(asset.id);
  const closedIso = closedAt ? isoDay(closedAt) : undefined;
  return {
    asset,
    instrument,
    organization: data.organizations.find((o) => o.id === instrument.organizationId),
    earned,
    share: 0,
    tax: taxed ? taxed.withheld + taxed.toPay : 0,
    avgRate: rateOf(earned, balanceDays),
    from,
    to: later(from, earlier(end, `${year}-12-31`)),
    closedInYear: !!closedIso && closedIso >= jan1 && closedIso < nextJan1,
    balanceDays,
  };
}

/**
 * Сумма остатков по дням отрезка [from, end) за один проход.
 *
 * При капитализации тело растёт каждый день — берём все дни. Без неё оно меняется
 * только в день операции или выплаты: выбираем ровно эти даты (в т.ч. до from), а
 * не каждый день, — лишние точки исказили бы выплату после исправления остатка.
 */
function sumBalanceByDay(asset: Asset, instrument: FinancialInstrument, from: string, end: string): number {
  const daily = (asset.capitalization ?? instrument.capitalization) === 'capitalize';
  const dates = daily
    ? Array.from({ length: diffDays(from, end) }, (_, k) => addDays(from, k))
    : [...new Set([
        asset.openDate,
        ...(asset.balanceAdjustments ?? []).map((a) => a.date),
        ...payoutBoundaryDates(asset, instrument, end),
      ])].filter((d) => d < end).sort();
  return accrualSeries(asset, instrument, dates).reduce((sum, p, k) => {
    const days = diffDays(later(dates[k], from), dates[k + 1] ?? end);
    return sum + p.balanceNow * Math.max(0, days);
  }, 0);
}

function rateOf(income: number, balanceDays: number): number {
  return balanceDays > 0 ? ((income * 365) / balanceDays) * 100 : 0;
}

const cache = new WeakMap<AppData, Map<string, HistoryYear>>();

/** Год целиком. Кэш — на объект данных, год и день. */
export function historyYear(data: AppData, year: number, now: Date = new Date()): HistoryYear {
  const key = `${year}|${isoDay(now)}`;
  let byKey = cache.get(data);
  if (!byKey) cache.set(data, (byKey = new Map()));
  let hit = byKey.get(key);
  if (!hit) byKey.set(key, (hit = build(data, year, now)));
  return hit;
}

function build(source: AppData, year: number, now: Date): HistoryYear {
  // У закрытого года — курсы, запомненные на его конец (как в налоге и графике).
  const data = dataForYear(source, year, now);
  const current = year === now.getFullYear();
  const months = monthlyIncomeHistory(source, year, now);
  const ty = taxYear(source, year, now);
  const yearStart = new Date(year, 0, 1);
  const yearEnd = new Date(year + 1, 0, 1);
  const today = startOfDay(now);

  const built = buildHistoryItems(data, now).items
    .filter((it) => it.openDate < yearEnd && it.openDate <= today && !(it.closedAt && it.closedAt < yearStart))
    .map((it) => buildRow(data, it, year, ty.fact, now));

  const earned = months.totalEarned;
  const tax = ty.fact.tax + ty.fact.platform.tax;
  const net = earned - tax;
  const balanceDays = built.reduce((s, r) => s + r.balanceDays, 0);

  let forecast: HistoryYear['forecast'];
  if (current) {
    const fullEarned = assetYearIncomes(source, now).reduce((s, r) => s + r.annual, 0);
    const fullTax = ty.full.tax + ty.full.platform.tax;
    forecast = { earned: fullEarned, tax: fullTax, net: fullEarned - fullTax };
  }

  return {
    year,
    current,
    earned,
    tax,
    net,
    avgRate: rateOf(earned, balanceDays),
    netRate: rateOf(net, balanceDays),
    toPay: ty.fact.toPay,
    dueDate: ty.dueDate,
    forecast,
    months,
    rows: built
      .filter((r) => Math.abs(r.earned) >= NOTHING || r.tax >= NOTHING)
      .map(({ balanceDays: _, ...r }) => ({ ...r, share: earned > 0 ? Math.min(1, Math.max(0, r.earned / earned)) : 0 }))
      .sort((a, b) => b.earned - a.earned),
  };
}

/** Срок доплаты ещё не прошёл (сам день срока — не прошёл). */
export function isDuePending(year: HistoryYear, now: Date = new Date()): boolean {
  return year.toPay >= 1 && startOfDay(now) <= parseLocal(year.dueDate);
}
