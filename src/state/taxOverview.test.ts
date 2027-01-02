import type { Asset } from '@/domain/types';
import { emptyAppData, type AppData } from '@/storage/types';
import { taxOverview } from './taxOverview';
import * as taxModel from './taxYear';
import { taxYear } from './taxYear';

const mid = new Date(2027, 6, 1);
const deposit = (id: string, bank: string, gross: number): Asset => ({
  id, instrumentId: bank, currency: 'RUB', rate: 10, amount: gross * 365 / 334 / 0.1,
  openDate: '2027-01-10', endDate: '2027-12-10', status: 'active',
});
function make(...assets: Asset[]): AppData {
  const data = emptyAppData();
  data.params = { ...data.params, incomeOver24: true, otherIncome: { amount: 2_400_000, basis: 'yearGross', year: 2027 } };
  data.keyRateHistory = [{ date: '2026-06-22', rate: 14.25 }, { date: '2025-12-22', rate: 16 }];
  data.organizations = ['A', 'B', 'C'].map(id => ({ id, name: 'Банк', type: 'Банк', color: '#000000' }));
  data.instruments = data.organizations.map(o => ({
    id: o.id, organizationId: o.id, name: 'Вклад', typeId: 'deposit', behavior: 'term', payoutPeriod: 'end',
  }));
  data.assets = assets;
  return data;
}

test.each([
  { banks: ['A', 'B'], count: 2, held: 0, due: 6000 },
  { banks: ['A', 'A'], count: 1, held: 5200, due: 800 },
  { banks: ['A'], count: 1, held: 5200, due: 800 },
])('ФНС и отдельные лимиты $banks', ({ banks, count, held, due }) => {
  const data = make(...banks.map((b, i) => deposit(String(i), b, 200_000 / banks.length)));
  const result = taxOverview(data, 2027, mid);
  expect(result.banks).toHaveLength(count);
  expect(result.annual.full.tax).toBeCloseTo(6000, 5);
  expect(result.annual.full.toPay).toBeCloseTo(due, 5);
  expect(result.banks.reduce((s, b) => s + b.annualHeld, 0)).toBeCloseTo(held, 5);
  expect(result.banks[0].remaining).toBe(160_000);
  expect(result.banks[0].crossing).toBe(count === 1 ? '2027-12-10' : undefined);
  expect(result.annual.dueDate).toBe('2028-12-01');
  expect(result.point.paid).toBe(0);
});

test('порог считается в день выплаты, ровно лимит не превышен', () => {
  const data = make(deposit('1', 'A', 160_000), deposit('2', 'B', 170_000));
  const now = new Date(2027, 11, 20);
  expect(taxOverview(data, 2027, now, '2027-12-09').point.paid).toBe(0);
  const r = taxOverview(data, 2027, now, '2027-12-10');
  expect(r.banks.map(b => b.org.id)).toEqual(['B', 'A']);
  expect(r.banks[1].crossing).toBeUndefined();
  expect(r.banks[0].held).toBeCloseTo(1300, 5);
  expect(r.banks[0].remaining).toBe(0);
});

test('НС и вклад одного банка, брокер и ЦФА отдельно', () => {
  const data = make(deposit('1', 'A', 100_000), deposit('2', 'B', 100_000), deposit('3', 'C', 300_000));
  Object.assign(data.instruments[1], { organizationId: 'A', typeId: 'savings', behavior: 'perpetual', payoutPeriod: 'monthly' });
  data.instruments[2].typeId = 'dfa';
  const first = taxOverview(data, 2027, mid);
  expect(first.banks).toHaveLength(1);
  expect(first.banks[0].annualPaid).toBeGreaterThan(160_000);
  expect(first.annual.full.platform.income).toBeCloseTo(300_000, 5);
  data.organizations[0].type = 'Брокер';
  expect(taxOverview({ ...data }, 2027, mid).hasUnknownBank).toBe(true);
  expect(taxOverview({ ...data }, 2027, mid).banks).toHaveLength(0);
});

test('ежедневная капитализация с изменением ставки, дата по независимому подсчёту', () => {
  const a = deposit('1', 'A', 1);
  Object.assign(a, { amount: 3_000_000, openDate: '2027-01-01', capitalization: 'capitalize',
    payoutPeriod: 'daily', rateAdjustments: [{ id: 'r', date: '2027-02-01', rate: 20 }] });
  let n = 0, value = a.amount;
  while (value <= a.amount + 160_000) {
    value *= 1 + (n < 31 ? 0.1 : 0.2) / 365;
    n++;
  }
  const expected = new Date(Date.UTC(2027, 0, 1 + n)).toISOString().slice(0, 10);
  expect(taxOverview(make(a), 2027, mid).banks[0].crossing).toBe(expected);
});

test('пустой портфель, прошлый режим и архив без повторного начисления', () => {
  expect(taxOverview(make(), 2027, mid).banks).toHaveLength(0);
  const a = deposit('1', 'A', 200_000);
  Object.assign(a, { status: 'closed', closedDate: a.endDate });
  const data = make(a);
  data.organizations[0].archived = true;
  const old = taxOverview(data, 2026, mid);
  expect(old.annual.dueDate).toBe('2027-12-01');
  expect(old.banks).toHaveLength(0);
  const next = new Date(2028, 1, 1);
  const past = taxOverview(data, 2027, next);
  expect(past.banks[0].paid).toBeCloseTo(200_000, 5);
  expect(past.banks[0].held).toBeCloseTo(5200, 5);
  expect(taxOverview(data, 2028, next).banks).toHaveLength(0);
  expect(past.point).toBe(taxYear(data, 2027, next).full);
});

test('подтверждённое удержание берётся из выплаты, после даты среза оно ещё не видно', () => {
  const a = deposit('1', 'A', 200_000);
  a.payouts = [{ id: 'fact', date: '2027-12-10', action: 'keep', amount: 200_000, withheld: 5000 }];
  const data = make(a);
  const before = JSON.stringify(data);
  const now = new Date(2027, 11, 15);
  expect(taxOverview(data, 2027, now, '2027-12-09').banks[0].held).toBe(0);
  const r = taxOverview(data, 2027, now);
  expect(r.banks[0].held).toBe(5000);
  expect(r.annual.full.toPay).toBeCloseTo(1000, 5);
  expect(JSON.stringify(data)).toBe(before);
});

test('остаток и дата превышения определяют порядок, льготный вклад не тратит лимит', () => {
  const a = deposit('1', 'A', 220_000);
  const b = { ...deposit('2', 'B', 280_000), endDate: '2027-10-30' };
  const c = { ...deposit('3', 'C', 10_000_000), rate: 1 };
  const result = taxOverview(make(a, b, c), 2027, mid);
  expect(result.banks.map(row => row.org.id)).toEqual(['B', 'A']);
  expect(result.banks[0].crossing).toBe('2027-10-30');
  const low = { ...deposit('4', 'A', 100_000), endDate: '2027-03-01' };
  const high = { ...deposit('5', 'B', 100_000), endDate: '2027-05-01' };
  expect(taxOverview(make(low, high), 2027, mid).banks.map(row => row.org.id)).toEqual(['B', 'A']);
});

test('архивный актив не продолжает получать проценты после закрытия', () => {
  const a = deposit('1', 'A', 350_000);
  a.status = 'archived';
  a.closedDate = '2027-02-10';
  const r = taxOverview(make(a), 2027, mid);
  expect(r.banks[0].paid).toBeCloseTo(350_000 * 31 / 334, 5);
  expect(r.banks[0].annualPaid).toBeCloseTo(r.banks[0].paid, 5);
  expect(r.banks[0].crossing).toBeUndefined();
});

describe('Текущая ступень и годовой прогноз', () => {
  const dec = new Date(2027, 11, 31);
  const withIncome = (amount: number, ...assets: Asset[]) => {
    const data = make(...assets);
    data.params.otherIncome = { year: 2027, amount, basis: 'yearGross' };
    return data;
  };

  test.each([
    [4_800_000, 13, 15, 2_400_000],
    [10_000_000, 15, 18, 5_000_000],
    [40_000_000, 18, 20, 20_000_000],
    [100_000_000, 20, 22, 50_000_000],
  ])('при годовом доходе %i повышенная ставка только после порога', (amount, rate, nextRate, threshold) => {
    const data = withIncome(amount);
    const day = (date: string) => taxOverview(data, 2027, dec, date);
    expect(day('2027-06-29').position?.rate).toBe(rate);
    const exact = day('2027-06-30');
    expect(exact.position).toMatchObject({ rate, nextRate, baseRub: threshold, leftRub: 0 });
    expect(exact.transition).toBe('2027-07-01');
    expect(day('2027-07-01').position?.rate).toBe(nextRate);
    expect(day('2027-12-31').position?.toPay).toBe(0);
  });

  test('зарплата на руки пересчитывается за год, в январе учитывается только прошедшая часть', () => {
    const data = make();
    data.params.otherIncome = { year: 2027, amount: 344_000, basis: 'monthNet' };
    const jan = taxOverview(data, 2027, new Date(2027, 0, 2));
    expect(jan.annual.otherIncome).toBeCloseTo(4_800_000, 5);
    expect(jan.position?.rate).toBe(13);
    expect(jan.position?.other).toBeCloseTo(400_000 / 31, 6);
    expect(jan.transition).toBe('2027-07-01');
    expect(jan.annual.rates).toEqual([15]);
    expect(taxOverview(data, 2027, new Date(2027, 0, 1)).position?.other).toBe(0);
  });

  test('ранняя выплата и поздняя зарплата: удержание банка не меняется, годовая доплата сохраняется', () => {
    const term = { ...deposit('1', 'A', 200_000), openDate: '2026-01-01', endDate: '2027-01-01', amount: 2_000_000 };
    const data = withIncome(4_800_000, term);
    const jan = taxOverview(data, 2027, dec, '2027-01-01');
    expect(jan.limitDate).toBe('2027-01-01');
    expect(jan.position?.baseRub).toBeCloseTo(40_000 + 400_000 / 31, 5);
    expect(jan.position?.toPay).toBeCloseTo(0, 5);
    expect(jan.point.withheld).toBeCloseTo(5200, 5);
    expect(jan.annual.full.toPay).toBeCloseTo(800, 5);
    expect(jan.transition).toBe('2027-06-28');
    const later = taxOverview(data, 2027, dec, '2027-06-30');
    expect(later.position?.rate).toBe(15);
    expect(later.position?.toPay).toBeCloseTo(800, 5);
    expect(later.point.withheld).toBeCloseTo(5200, 5);
    expect(later.annual.full).toEqual(jan.annual.full);
  });

  test('общий лимит один, купон вне лимита, прогрессия по совокупной базе', () => {
    const data = withIncome(4_970_000, deposit('1', 'A', 100_000), deposit('2', 'B', 100_000), deposit('3', 'C', 10_000));
    data.instruments[2].typeId = 'bond';
    const r = taxOverview(data, 2027, dec, '2027-12-31');
    expect(r.point.base).toBeCloseTo(40_000, 5);
    expect(r.position?.baseRub).toBeCloseTo(5_020_000, 5);
    expect(r.position?.rate).toBe(18);
    expect(r.point.withheld).toBe(0);
    expect(r.point.platform.tax).toBeCloseTo(1300, 5);
    expect(r.position?.toPay).toBeCloseTo(30_000 * 0.15 + 20_000 * 0.18 - 1300, 5);
    expect(r.position?.toPay).toBe(r.annual.full.toPay);
  });

  test('флаг, старая ставка и сумма другого года не задают текущую ступень', () => {
    for (const flag of [true, undefined]) {
      const data = make(deposit('1', 'A', 200_000));
      data.params.incomeOver24 = flag;
      data.params.taxRate = 15;
      data.params.otherIncome = flag ? { year: 2026, amount: 8_000_000, basis: 'yearGross' } : undefined;
      const r = taxOverview(data, 2027, mid);
      expect(r.position).toBeUndefined();
      expect(r.transition).toBeUndefined();
      expect(r.annual.full.toPay).toBeCloseTo(800, 5);
      expect(taxOverview(data, 2026, mid).position).toBeUndefined();
    }
  });

  test('курс пересчитывает базу в рубли, дату не сдвигает', () => {
    const data = withIncome(4_800_000, deposit('1', 'A', 200_000));
    data.settings.defaultCurrency = 'USD';
    data.manualRates.USD = 100;
    const r = taxOverview(data, 2027, dec, '2027-12-31');
    expect(r.position?.baseRub).toBeCloseTo(4_840_000, 5);
    expect(r.position?.leftRub).toBeCloseTo(160_000, 5);
    expect(r.position?.toPay).toBeCloseTo(8, 5);
  });
});

test('для смены даты повторный дневной график не нужен, после правки данных прогноз обновляется', () => {
  const data = make(deposit('1', 'A', 250_000));
  const series = jest.spyOn(taxModel, 'taxCurve');
  try {
    const first = taxOverview(data, 2027, mid);
    expect(first.limitDate).toBe('2027-12-10');
    taxOverview(data, 2027, mid, '2027-02-12');
    expect(series.mock.calls.filter(call => call[2].length >= 365)).toHaveLength(1);
    const edited = { ...data, assets: [{ ...data.assets[0], endDate: '2027-11-15' }] };
    expect(taxOverview(edited, 2027, mid).limitDate).toBe('2027-11-15');
    expect(series.mock.calls.filter(call => call[2].length >= 365)).toHaveLength(2);
  } finally {
    series.mockRestore();
  }
});

test('ответ «нет» без суммы не даёт точного остатка, малая выплата не подменяет его зарплатой', () => {
  const data = make(deposit('1', 'A', 200_000));
  data.params.incomeOver24 = false;
  data.params.otherIncome = undefined;
  const r = taxOverview(data, 2027, mid);
  expect(r.position?.rate).toBe(13);
  expect(r.position?.leftRub).toBeUndefined();
  expect(r.transition).toBeUndefined();
});

test('порог на дату по доходу до налога, февраль високосного года и переход между годами', () => {
  const data = make();
  data.params.otherIncome = { year: 2028, amount: 3_600_000, basis: 'yearGross' };
  const march = new Date(2028, 2, 1);
  expect(taxOverview(data, 2028, march).position?.baseRub).toBe(600_000);
  expect(taxOverview(data, 2028, march, '2028-02-28').position?.other).toBeCloseTo(300_000 * (1 + 28 / 29), 5);
  expect(taxOverview(data, 2027, march).position).toBeUndefined();
});
