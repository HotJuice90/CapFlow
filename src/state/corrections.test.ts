import { accrualSeries, calculate } from '@/calc';
import type { Asset, BalanceAdjustment, FinancialInstrument } from '@/domain/types';
import { emptyAppData, type AppData } from '@/storage/types';
import { historyYear } from './history';
import { assetTimeline, capitalHistorySeries, earnedInPeriod, goalsProgress, monthlyIncomeHistory, portfolioSummary } from './selectors';
import { taxYear } from './taxYear';

/**
 * Исправление остатка без капитализации. Все ожидаемые числа выведены из смысла
 * поля, а не из кода: в исправлении вводят ВЕСЬ остаток в банке, доход отрезка =
 * новый остаток − остаток на его начало (см. BalanceAdjustment.isCorrection).
 */
type Mode = 'без графика' | 'ежедневно' | 'ежемесячно' | 'вклад помесячно' | 'вклад в конце';
const MODES: Mode[] = ['без графика', 'ежедневно', 'ежемесячно', 'вклад помесячно', 'вклад в конце'];
const inst = (m: Mode): FinancialInstrument => ({
  id: 'i', organizationId: 'o', name: m, capitalization: 'none',
  ...(m.startsWith('вклад') ? { typeId: 'deposit', behavior: 'term' } : { typeId: 'savings', behavior: 'perpetual' }),
  payoutPeriod: m === 'ежедневно' ? 'daily' : m === 'ежемесячно' || m === 'вклад помесячно' ? 'monthly' : undefined,
});
const FACT = 2_486_199;
const fix = (date: string, amount: number, id = date): BalanceAdjustment => ({ id, date, amount, isCorrection: true });
const mk = (m: Mode, over: Partial<Asset> = {}): Asset => ({
  id: 'a', instrumentId: 'i', amount: 2_000_000, currency: 'RUB', rate: 16, openDate: '2024-03-10', status: 'active',
  balanceAdjustments: [fix('2025-09-15', FACT)],
  ...(m.startsWith('вклад') ? { endDate: '2027-03-10' } : {}),
  ...over,
});
const make = (m: Mode, a: Asset): AppData => ({
  ...emptyAppData(),
  organizations: [{ id: 'o', name: 'Банк', type: 'Банк', color: '#000000' }],
  instruments: [inst(m)],
  assets: [a],
});
const NOW = new Date(2026, 11, 22, 12);
const at = (m: Mode, a: Asset, iso: string) => accrualSeries(a, inst(m), [iso])[0];
const days = (from: string, n: number) =>
  Array.from({ length: n }, (_, k) => new Date(Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8) + k)).toISOString().slice(0, 10));

describe.each(MODES)('исправление остатка: %s', (m) => {
  const a = mk(m);
  const data = make(m, a);

  test('в день исправления на счёте ровно то, что в банке', () => {
    expect(at(m, a, '2025-09-15').currentValue).toBeCloseTo(FACT, 4);
    expect(at(m, a, '2025-09-15').accrued).toBeCloseTo(FACT - 2_000_000, 4);
  });

  test('дальше растёт от факта, график приходит в то же число, что главная', () => {
    const now = calculate(a, inst(m), data.params, NOW);
    expect(now.currentValue - 2_000_000).toBeCloseTo(now.accrued, 4);
    expect(now.balanceNow - now.invested + (now.currentValue - now.balanceNow)).toBeCloseTo(now.accrued, 4);
    // 463 дня по 16% от 2 486 199; с ежемесячной выплатой проценты ещё и на проценты.
    const simple = FACT + (FACT * 0.16 * 463) / 365;
    if (m === 'ежемесячно') expect(now.currentValue).toBeGreaterThan(simple);
    else expect(now.currentValue).toBeCloseTo(simple, 4);
    for (const w of ['all', 'year', 'month', 700] as const) {
      const s = capitalHistorySeries(data, w, NOW);
      expect(s[s.length - 1]).toBeCloseTo(portfolioSummary(data, NOW).workingCapital, 4);
    }
    const all = capitalHistorySeries(data, 'all', NOW);
    // Без ступеньки в день исправления: шаг любого дня — не больше пары недель дохода.
    for (let k = 1; k < all.length; k++) expect(Math.abs(all[k] - all[k - 1])).toBeLessThan(15_000);
  });

  test('ответ на дату не зависит от остальных запрошенных дат', () => {
    const list = days('2024-03-10', 1000);
    const series = accrualSeries(a, inst(m), list);
    for (let k = 0; k < list.length; k += 37) {
      const one = at(m, a, list[k]);
      expect(series[k].accrued).toBeCloseTo(one.accrued, 4);
      expect(series[k].currentValue).toBeCloseTo(one.currentValue, 4);
      expect(calculate(a, inst(m), data.params, list[k]).currentValue).toBeCloseTo(one.currentValue, 4);
    }
  });

  test('доход по годам и месяцам складывается в доход за всё время', () => {
    const years = [2024, 2025, 2026].map((y) => ({ h: historyYear(data, y, NOW), months: monthlyIncomeHistory(data, y, NOW) }));
    for (const { h, months } of years) expect(h.earned).toBeCloseTo(months.totalEarned, 4);
    const total = calculate(a, inst(m), data.params, NOW).accrued;
    expect(years.reduce((s, y) => s + y.h.earned, 0)).toBeCloseTo(total, 4);
    expect(earnedInPeriod(data, 'all', NOW)).toBeCloseTo(total, 4);
  });

  test('исправление в будущем не меняет сегодняшних чисел', () => {
    jest.useFakeTimers({ now: NOW });
    try {
      const later = { ...a, balanceAdjustments: [...a.balanceAdjustments!, fix('2027-02-01', 9_000_000)] };
      for (const d of ['2025-12-31', '2026-12-22', '2027-01-31']) {
        expect(at(m, later, d).currentValue).toBeCloseTo(at(m, a, d).currentValue, 6);
      }
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('налог закрытого года', () => {
  // 486 199 за 554 дня: на 2025-й до исправления 257 дней, после — 108 дней по 16%
  // от новой суммы. Лимит 2025 года — 210 000, ставка 13%.
  const income = ((FACT - 2_000_000) / 554) * 257 + (FACT * 0.16 * 108) / 365;
  test.each(['без графика', 'ежедневно', 'вклад помесячно'] as Mode[])('2025: %s', (m) => {
    const tax = taxYear(make(m, mk(m)), 2025, NOW).full.tax;
    // «ежедневно» и «помесячно» отличаются только тем, какие выплаты попали в год.
    expect(Math.abs(tax - (income - 210_000) * 0.13)).toBeLessThan(m === 'вклад помесячно' ? 700 : 40);
  });
});

describe('исправление и другие операции', () => {
  const m: Mode = 'без графика';
  const open = { amount: 1_000_000, rate: 10, openDate: '2026-01-01' };

  test('смена ставки внутри отрезка не прибавляет проценты второй раз', () => {
    const a = mk(m, { ...open, rateAdjustments: [{ id: 'r', date: '2026-03-01', rate: 5 }], balanceAdjustments: [fix('2026-05-01', 1_020_000)] });
    expect(at(m, a, '2026-05-01').accrued).toBeCloseTo(20_000, 6);
    expect(at(m, a, '2026-05-01').currentValue).toBeCloseTo(1_020_000, 6);
  });

  test('несколько исправлений подряд, последнее вниз', () => {
    const a = mk(m, { ...open, balanceAdjustments: [fix('2026-03-01', 1_030_000), fix('2026-04-01', 1_050_000), fix('2026-05-01', 990_000)] });
    expect(['2026-03-01', '2026-04-01', '2026-05-01'].map((d) => Math.round(at(m, a, d).accrued))).toEqual([30_000, 50_000, -10_000]);
    expect(at(m, a, '2026-05-01').currentValue).toBeCloseTo(990_000, 6);
    expect(at(m, a, '2026-04-16').accrued).toBeCloseTo(20_000, 6); // половина отрезка 30 дней
  });

  test('после пополнения отрезок считается от него', () => {
    const a = mk(m, { ...open, balanceAdjustments: [{ id: 't', date: '2026-02-01', amount: 1_500_000, kind: 'body' }, fix('2026-04-01', 1_530_000)] });
    const jan = (1_000_000 * 0.1 * 31) / 365;
    expect(at(m, a, '2026-02-01').accrued).toBeCloseTo(jan, 6);
    expect(at(m, a, '2026-04-01').accrued).toBeCloseTo(30_000, 6); // 1 530 000 − 1 500 000 внесённых
    expect(calculate(a, inst(m), emptyAppData().params, '2026-04-01').invested).toBeCloseTo(1_500_000, 6);
  });

  test('в день пополнения: до него — доход, после него — уточнение суммы', () => {
    const top: BalanceAdjustment = { id: 't', date: '2026-02-01', amount: 1_510_000, kind: 'body' };
    const before = mk(m, { ...open, balanceAdjustments: [fix('2026-02-01', 1_010_000), top] });
    expect(at(m, before, '2026-02-01').accrued).toBeCloseTo(10_000, 6);
    expect(at(m, before, '2026-02-01').currentValue).toBeCloseTo(1_510_000, 6);
    const after = mk(m, { ...open, balanceAdjustments: [top, fix('2026-02-01', 1_400_000)] });
    expect(at(m, after, '2026-02-01').accrued).toBeCloseTo((1_000_000 * 0.1 * 31) / 365, 6);
    expect(at(m, after, '2026-02-01').currentValue).toBeCloseTo(1_400_000, 6);
  });

  test('вывод процентов после исправления не трогает вложенное', () => {
    const a = mk('ежедневно', { ...open, balanceAdjustments: [fix('2026-03-01', 1_020_500), { id: 'w', date: '2026-03-01', amount: 1_000_000, kind: 'interest' }] });
    const d = calculate(a, inst('ежедневно'), emptyAppData().params, '2026-03-01');
    expect([d.currentValue, d.invested, d.accrued].map(Math.round)).toEqual([1_000_000, 1_000_000, 20_500]);
  });

  test('выплата в кошелёк в день исправления остаётся доходом, но не остатком', () => {
    const a = mk('ежемесячно', { ...open, payouts: [{ id: 'p', date: '2026-02-01', action: 'wallet', amount: 8_000 }], balanceAdjustments: [fix('2026-02-01', 1_000_000)] });
    expect(at('ежемесячно', a, '2026-02-01').currentValue).toBeCloseTo(1_000_000, 6);
    expect(at('ежемесячно', a, '2026-02-01').accrued).toBeCloseTo(8_000, 6);
  });

  test('вклад: исправление после окончания срока не начисляет лишнего', () => {
    const a = mk('вклад в конце', { ...open, endDate: '2026-04-01', balanceAdjustments: [fix('2026-05-01', 1_025_000)] });
    for (const d of ['2026-04-01', '2026-05-01', '2026-11-01']) expect(at('вклад в конце', a, d).accrued).toBeCloseTo(25_000, 6);
    expect(calculate(a, inst('вклад в конце'), emptyAppData().params, '2026-11-01').currentValue).toBeCloseTo(1_025_000, 6);
  });

  test('в истории операций — расхождение с моделью, а не весь доход', () => {
    const a = mk(m);
    const e = assetTimeline(a, inst(m), emptyAppData().params).find((x) => x.isCorrection);
    expect(e?.amountDelta).toBeCloseTo(FACT - (2_000_000 + 2_000_000 * 0.16 * (297 / 366 + 257 / 365)), 4); // 2024-й високосный
  });
});

describe('дни до открытия актива', () => {
  // График портфеля и цель начинаются раньше, чем открыт второй актив.
  test.each(['none', 'capitalize'] as const)('процентов за них нет: %s', (capitalization) => {
    const i = { ...inst('ежедневно'), capitalization };
    const a = mk('ежедневно', { openDate: '2026-06-01', balanceAdjustments: [] });
    const series = accrualSeries(a, i, ['2026-01-01', '2026-03-01', '2026-06-01', '2026-12-01']);
    expect(series.slice(0, 3).map((p) => p.accrued)).toEqual([0, 0, 0]);
    expect(series[3].accrued).toBeCloseTo(accrualSeries(a, i, ['2026-12-01'])[0].accrued, 6);
  });

  test('график двух активов и цель сходятся с главной и доходом', () => {
    const first = mk('без графика', { openDate: '2025-01-01', balanceAdjustments: [] });
    const second = mk('без графика', { id: 'b', openDate: '2026-06-01', balanceAdjustments: [] });
    const data: AppData = {
      ...make('без графика', first),
      assets: [first, second],
      goals: [{
        id: 'g', title: 'Цель', kind: 'amount', targetAmount: 100_000_000, currency: 'RUB',
        startDate: '2025-01-01', createdAt: '2025-01-01T00:00:00.000Z', status: 'active',
      }],
    };
    const s = capitalHistorySeries(data, 'all', NOW);
    expect(s[s.length - 1]).toBeCloseTo(portfolioSummary(data, NOW).workingCapital, 4);
    expect(goalsProgress(data, NOW)[0].filledAmount).toBeCloseTo(earnedInPeriod(data, 'all', NOW), 4);
  });
});
