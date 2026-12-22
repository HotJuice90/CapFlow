import type { Asset, FinancialInstrument, Organization } from '@/domain/types';
import { emptyAppData, type AppData } from '@/storage/types';
import { accrualSeries } from '@/calc';
import { defaultHistoryYear, historyYear, historyYears, isDuePending, type HistoryYear } from './history';
import { analyticsSummary, isPastYearMatured, monthlyIncomeHistory } from './selectors';

const org = (id: string): Organization => ({ id, name: `Банк ${id}`, type: 'Банк', color: '#000000' });
const deposit: FinancialInstrument = {
  id: 'dep', organizationId: 'A', name: 'Вклад', typeId: 'deposit', behavior: 'term', capitalization: 'none',
};
const savings: FinancialInstrument = {
  id: 'sav', organizationId: 'B', name: 'Счёт', typeId: 'savings', behavior: 'perpetual',
  capitalization: 'none', payoutPeriod: 'monthly',
};
const daily: FinancialInstrument = { ...savings, id: 'day', organizationId: 'A', capitalization: 'capitalize', payoutPeriod: 'daily' };
const dfa: FinancialInstrument = { ...deposit, id: 'dfa', organizationId: 'C', name: 'ЦФА', typeId: 'dfa' };

const mk = (id: string, instrumentId: string, openDate: string, over: Partial<Asset> = {}): Asset => ({
  id, instrumentId, amount: 3_000_000, currency: 'RUB', rate: 15, openDate, status: 'active', payoutsSince: openDate, ...over,
});
const make = (assets: Asset[], over: Partial<AppData> = {}): AppData => ({
  ...emptyAppData(),
  organizations: ['A', 'B', 'C'].map(org),
  instruments: [deposit, savings, daily, dfa],
  assets,
  params: { taxRate: 13, keyRate: 14.25, taxFreeLimit: 160_000 },
  ...over,
});
const sum = (y: HistoryYear, f: (r: HistoryYear['rows'][number]) => number) => y.rows.reduce((s, r) => s + f(r), 0);
const row = (y: HistoryYear, id: string) => y.rows.find((r) => r.asset.id === id);

const mixed = () => make([
  mk('long', 'dep', '2026-03-10', { endDate: '2027-04-10' }),
  mk('acc', 'sav', '2026-02-01', {
    balanceAdjustments: [
      { id: '1', date: '2026-05-15', amount: 5_000_000, kind: 'body' },
      { id: '2', date: '2026-08-20', amount: 5_050_000, isCorrection: true },
    ],
    rateAdjustments: [{ id: 'r', date: '2026-09-07', rate: 13 }],
  }),
  mk('cap', 'day', '2025-11-03', { rate: 14 }),
  mk('closed', 'dep', '2026-01-20', { endDate: '2026-12-01', status: 'closed', closedDate: '2026-05-14' }),
  mk('usd', 'dep', '2026-04-01', { endDate: '2027-02-01', currency: 'USD', amount: 20_000, rate: 5 }),
  mk('dfa', 'dfa', '2026-02-10', { endDate: '2027-01-20', amount: 1_000_000, rate: 20 }),
]);

describe('год сходится', () => {
  const cases: [string, number, Date][] = [
    ['2026 идёт', 2026, new Date(2026, 11, 22, 15)],
    ['2026 закрыт', 2026, new Date(2027, 0, 15, 9)],
    ['2027 идёт', 2027, new Date(2027, 6, 1)],
    ['2027 закрыт', 2027, new Date(2028, 2, 1)],
  ];
  test.each(cases)('%s', (_, year, now) => {
    const data = mixed();
    const y = historyYear(data, year, now);
    expect(y.earned).toBe(monthlyIncomeHistory(data, year, now).totalEarned);
    expect(Math.abs(sum(y, (r) => r.earned) - y.earned)).toBeLessThan(0.01);
    expect(Math.abs(sum(y, (r) => r.tax) - y.tax)).toBeLessThan(0.01);
    expect(sum(y, (r) => r.share)).toBeCloseTo(1, 6);
    expect(y.tax).toBeGreaterThan(0);
    expect(y.net).toBeCloseTo(y.earned - y.tax, 6);
    expect(y.netRate).toBeLessThan(y.avgRate);
    const order = y.rows.map((r) => r.earned);
    expect(order).toEqual([...order].sort((a, b) => b - a));
  });
});

describe('какие инструменты попадают в год', () => {
  const now = new Date(2028, 0, 20);

  test('закрытый в мае есть в своём году и отсутствует в следующем', () => {
    const data = mixed();
    const r = row(historyYear(data, 2026, now), 'closed')!;
    expect([r.from, r.to, r.closedInYear]).toEqual(['2026-01-20', '2026-05-14', true]);
    expect(row(historyYear(data, 2027, now), 'closed')).toBeUndefined();
  });

  test('вклад через Новый год делится, сумма равна доходу за срок', () => {
    const a = mk('x', 'dep', '2026-07-01', { endDate: '2027-02-01' });
    const data = make([a]);
    const y26 = row(historyYear(data, 2026, now), 'x')!;
    const y27 = row(historyYear(data, 2027, now), 'x')!;
    expect(y26.earned + y27.earned).toBeCloseTo(accrualSeries(a, deposit, ['2027-02-01'])[0].accrued, 4);
    expect([y26.from, y26.to, y27.from, y27.to]).toEqual(['2026-07-01', '2026-12-31', '2027-01-01', '2027-02-01']);
    // Выплата в конце срока: весь налог в году окончания.
    expect(y26.tax).toBe(0);
    expect(y27.tax).toBeGreaterThan(0);
  });

  test('просроченный незакрытый есть в своём году', () => {
    const a = mk('late', 'dep', '2026-02-01', { endDate: '2026-10-01' });
    expect(isPastYearMatured(a, deposit, now)).toBe(true);
    const data = make([a]);
    const r = row(historyYear(data, 2026, now), 'late')!;
    expect(r.earned).toBeGreaterThan(0);
    expect(r.to).toBe('2026-10-01');
    expect(r.avgRate).toBeCloseTo(15, 6);
    expect(historyYear(data, 2027, now).rows).toEqual([]);
  });

  test('площадку удалили: строка остаётся, сумма та же', () => {
    const data = mixed();
    const without = { ...data, organizations: [] };
    const y = historyYear(without, 2026, now);
    expect(y.rows.length).toBe(historyYear(data, 2026, now).rows.length);
    expect(y.rows.every((r) => r.organization === undefined)).toBe(true);
    expect(Math.abs(sum(y, (r) => r.earned) - y.earned)).toBeLessThan(0.01);
  });
});

describe('средняя ставка', () => {
  const now = new Date(2027, 0, 15);

  test('без пополнений равна ставке договора', () => {
    const y = historyYear(make([mk('x', 'dep', '2026-03-01', { endDate: '2026-11-01', rate: 17.5 })]), 2026, now);
    expect(y.avgRate).toBeCloseTo(17.5, 6);
    expect(y.rows[0].avgRate).toBeCloseTo(17.5, 6);
  });

  test('не меняется при удвоении суммы в середине года', () => {
    const a = mk('x', 'dep', '2026-01-01', {
      endDate: '2026-12-31', balanceAdjustments: [{ id: '1', date: '2026-07-01', amount: 6_000_000, kind: 'body' }],
    });
    expect(historyYear(make([a]), 2026, now).avgRate).toBeCloseTo(15, 6);
  });
});

describe('средняя ставка при исправлении остатка', () => {
  test('остаток считается по выплатам, а не завышается точками выборки', () => {
    // Исправление ровно на начисленное за январь: ставка остаётся договорной.
    const a = mk('x', 'sav', '2026-01-01', {
      amount: 1_000_000, balanceAdjustments: [{ id: '1', date: '2026-01-31', amount: 1_000_000 + (1_000_000 * 0.15 * 30) / 365, isCorrection: true }],
    });
    const y = historyYear(make([a]), 2026, new Date(2027, 0, 15));
    expect(Math.abs(y.avgRate - 15)).toBeLessThan(0.02);
  });
});

describe('закрытый и текущий год', () => {
  test('вклад задним числом меняет доход и налог закрытого года', () => {
    const now = new Date(2027, 4, 1);
    const before = make([mk('x', 'dep', '2026-01-10', { endDate: '2026-12-10' })]);
    const after = { ...before, assets: [...before.assets, mk('y', 'dep', '2026-02-10', { endDate: '2026-11-10' })] };
    expect(historyYear(after, 2026, now).earned).toBeGreaterThan(historyYear(before, 2026, now).earned);
    expect(historyYear(after, 2026, now).tax).toBeGreaterThan(historyYear(before, 2026, now).tax);
  });

  test('текущий год: доход как в аналитике, прогноз не меньше', () => {
    const now = new Date(2026, 8, 5);
    const data = mixed();
    const y = historyYear(data, 2026, now);
    expect(y.earned).toBeCloseTo(analyticsSummary(data, now).accrued, 6);
    expect(y.forecast!.earned).toBeGreaterThanOrEqual(y.earned);
    expect(historyYear(data, 2025, now).forecast).toBeUndefined();
  });

  test.each([2021, 2022])('%i год: налога по вкладам нет', (year) => {
    const data = make([mk('x', 'dep', `${year}-01-10`, { endDate: `${year}-12-10`, amount: 30_000_000 })]);
    const y = historyYear(data, year, new Date(2026, 5, 1));
    expect(y.earned).toBeGreaterThan(1_000_000);
    expect(y.tax).toBe(0);
    expect(y.net).toBe(y.earned);
  });
});

describe('выбор года и срок доплаты', () => {
  test('годы идут без пропусков, новые сверху', () => {
    const data = make([mk('x', 'dep', '2023-05-01', { endDate: '2023-09-01', status: 'closed', closedDate: '2023-09-01' }), mk('y', 'sav', '2026-01-01')]);
    const now = new Date(2026, 5, 1);
    expect(historyYears(data, now)).toEqual([2026, 2025, 2024, 2023]);
    const empty = historyYear(data, 2024, now);
    expect([empty.earned, empty.avgRate, empty.rows.length]).toEqual([0, 0, 0]);
    expect(historyYears(make([]), now)).toEqual([]);
  });

  test('в январе открываем прошлый год, если в нём был доход', () => {
    const data = make([mk('x', 'sav', '2026-06-01')]);
    expect(defaultHistoryYear(data, new Date(2027, 0, 15))).toBe(2026);
    expect(defaultHistoryYear(data, new Date(2027, 1, 1))).toBe(2027);
    expect(defaultHistoryYear(data, new Date(2026, 11, 22))).toBe(2026);
    expect(defaultHistoryYear(make([mk('x', 'sav', '2027-01-02')]), new Date(2027, 0, 15))).toBe(2027);
  });

  test('доплату напоминаем по 1 декабря включительно', () => {
    const data = make([mk('x', 'dep', '2026-01-10', { endDate: '2026-12-10' })]);
    const at = (now: Date) => isDuePending(historyYear(data, 2026, now), now);
    expect(at(new Date(2027, 11, 1, 18))).toBe(true);
    expect(at(new Date(2027, 11, 2))).toBe(false);
  });
});
