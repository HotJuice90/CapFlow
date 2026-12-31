import type { Asset, CalcParams, FinancialInstrument } from '@/domain/types';

/**
 * НДФЛ по правилам с 2027 года (363-ФЗ от 30.11.2026): банк удерживает налог
 * сам, но видит только свои выплаты; ФНС складывает все банки, применяет лимит
 * один раз и присылает доплату. Чистые функции, все суммы в рублях: и лимит, и
 * ступени шкалы в законе рублёвые. Годы до 2026 включительно считает tax.ts.
 */

/** Первый год, когда налог с процентов удерживают банки. */
export const AGENT_REGIME_FROM = 2027;
export const isAgentYear = (year: number): boolean => year >= AGENT_REGIME_FROM;

/** Плоская ставка: удержание банка в 2027 году, а также ЦФА и купоны. */
export const FLAT_RATE = 13;

/** Верхняя граница ступени, ₽ → ставка, %. */
export const NDFL_BRACKETS: readonly { upTo: number; rate: number }[] = [
  { upTo: 2_400_000, rate: 13 },
  { upTo: 5_000_000, rate: 15 },
  { upTo: 20_000_000, rate: 18 },
  { upTo: 50_000_000, rate: 20 },
  { upTo: Infinity, rate: 22 },
];

/** Налог по шкале с дохода от нуля. */
export function ndfl(income: number): number {
  let tax = 0;
  let from = 0;
  for (const { upTo, rate } of NDFL_BRACKETS) {
    if (income <= from) break;
    tax += ((Math.min(income, upTo) - from) * rate) / 100;
    from = upTo;
  }
  return tax;
}

/** Доход до налога по сумме «на руки» — обратная к `x − ndfl(x)`. */
export function grossFromNet(net: number): number {
  if (net <= 0) return 0;
  let from = 0;
  let left = net;
  for (const { upTo, rate } of NDFL_BRACKETS) {
    const keep = 1 - rate / 100;
    const netOfBracket = (upTo - from) * keep;
    if (left <= netOfBracket) return from + left / keep;
    left -= netOfBracket;
    from = upTo;
  }
  return from;
}

/** Ставка, по которой обложат следующий рубль сверх `income`. */
export function marginalRate(income: number): number {
  return NDFL_BRACKETS.find((b) => income < b.upTo)!.rate;
}

/** Ставки ступеней, которые задевает доход от `from` до `to`. Пусто не бывает. */
export function ndflRatesBetween(from: number, to: number): number[] {
  if (to <= from) return [marginalRate(from)];
  let lower = 0;
  const out: number[] = [];
  for (const { upTo, rate } of NDFL_BRACKETS) {
    if (from < upTo && to > lower) out.push(rate);
    lower = upTo;
  }
  return out;
}

/** Налог на проценты «сверху» прочего дохода: зарплата повышает ставку на
 *  проценты, а проценты ставку на зарплату — нет. */
export function interestTax(paid: number, limit: number, otherIncome: number): number {
  const base = Math.max(0, paid - limit);
  return ndfl(otherIncome + base) - ndfl(otherIncome);
}

/** Сколько банк должен был удержать с начала года со СВОИХ выплат: с 2027 —
 *  13% сверх лимита (ст. 225 п. 1.1). До 2027 банки не удерживали. */
export function bankWithheld(year: number, paidByBank: number, limit: number): number {
  if (!isAgentYear(year)) return 0;
  const base = Math.max(0, paidByBank - limit);
  return (base * FLAT_RATE) / 100;
}

/** С этого дохода начинается вторая ступень. */
export const SECOND_BRACKET_FROM = NDFL_BRACKETS[0].upTo;

/**
 * Прочий доход за год (зарплата), ₽ — нужен, только чтобы выбрать ступень.
 * Пока человек не ответил на вопрос про 2,4 млн, ответ выводим из ставки, которую
 * он сам поставил для 2026 года: больше 13% ставят те, у кого доход выше порога.
 */
export function otherIncomeOf(params: CalcParams): number {
  const high = params.incomeOver24 ?? params.taxRate > FLAT_RATE;
  if (!high) return 0;
  const other = params.otherIncome;
  if (!other || !(other.amount > 0)) return SECOND_BRACKET_FROM;
  return other.basis === 'monthNet' ? grossFromNet(other.amount * 12) : other.amount;
}

/**
 * Налог удерживает площадка со всего дохода, без лимита: ЦФА и брокерские
 * продукты по флагу актива, а с 2027 года — любые облигации и ЦФА.
 */
export function isPlatformTaxed(asset: Asset, instrument: FinancialInstrument, year: number): boolean {
  if (asset.taxWithheldByBank) return true;
  return isAgentYear(year) && (instrument.typeId === 'bond' || instrument.typeId === 'dfa');
}

// Учитывается вся история внутри года, включая ставку на его начало.
export function exemptDeposit(asset: Asset, instrument: FinancialInstrument, year: number): boolean {
  if (asset.currency !== 'RUB' || !['deposit', 'savings'].includes(instrument.typeId) ||
      (asset.rateCapAmount && (asset.rateAboveCap ?? 0) > 1)) return false;
  const start = year + '-01-01';
  const end = [asset.endDate, asset.closedDate, year + '-12-31'].filter((d): d is string => !!d).sort()[0];
  const history = [...(asset.rateAdjustments ?? [])].sort((a, b) => a.date.localeCompare(b.date));
  let rate = asset.rate;
  for (const point of history) {
    if (point.date > end) break;
    if (point.date > start && rate > 1) return false;
    rate = point.rate;
  }
  return rate <= 1;
}
