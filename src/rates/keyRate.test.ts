import { currentKeyRate, isLimitEstimated, maxKeyRateForYear, taxFreeLimitForYear } from './keyRate';

const history = [
  { date: '2026-06-22', rate: 14.25 },
  { date: '2026-04-27', rate: 14.5 },
  { date: '2026-03-23', rate: 15 },
  { date: '2026-02-16', rate: 15.5 },
  { date: '2025-12-22', rate: 16 },
  { date: '2025-10-27', rate: 16.5 },
];

describe('currentKeyRate', () => {
  it('берёт последнюю вступившую в силу, а не первую в списке', () => {
    expect(currentKeyRate(history, new Date(2026, 8, 26))).toBe(14.25);
  });

  it('не берёт точку, которая ещё не вступила в силу', () => {
    const announced = [{ date: '2026-12-01', rate: 13 }, ...history];
    expect(currentKeyRate(announced, new Date(2026, 8, 26))).toBe(14.25);
  });

  it('на дату до начала истории — 0', () => {
    expect(currentKeyRate(history, new Date(2020, 0, 1))).toBe(0);
  });
});

describe('taxFreeLimitForYear', () => {
  it('2026: максимум на 1-е число — 16% (январь), лимит 160 000', () => {
    expect(maxKeyRateForYear(history, 2026)).toBe(16);
    expect(taxFreeLimitForYear(history, 2026)).toBe(160_000);
  });

  it('2027: максимум ПРЕДЫДУЩЕГО года, а не своего — 160 000', () => {
    expect(taxFreeLimitForYear(history, 2027)).toBe(160_000);
  });

  it('2028: по ставкам 2027, пока они не известны — по последней', () => {
    expect(taxFreeLimitForYear(history, 2028)).toBe(142_500);
  });

  it('предварительный, пока впереди есть 1-е число базового года', () => {
    expect(isLimitEstimated(2027, new Date(2026, 10, 22))).toBe(true);
    expect(isLimitEstimated(2027, new Date(2026, 11, 21))).toBe(false);
    expect(isLimitEstimated(2028, new Date(2027, 5, 1))).toBe(true);
  });

  it('снижение внутри года не опускает лимит ниже максимума', () => {
    // На 1 января 2026 действовали 16% — они и задают лимит, хотя к июню 14,25%.
    expect(taxFreeLimitForYear(history, 2026)).toBeGreaterThan((1_000_000 * 14.25) / 100);
  });
});
