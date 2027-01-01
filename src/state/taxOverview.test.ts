import type { Asset } from '@/domain/types';
import { emptyAppData, type AppData } from '@/storage/types';
import { taxOverview } from './taxOverview';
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
