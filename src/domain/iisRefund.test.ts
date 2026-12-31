import { estimateRefund, settingsIncome, setReceipt } from './iisRefund';
import { emptyAppData } from '@/storage/types';
import { migrate } from '@/storage/migrate';
import { parseBackup, serializeBackup } from '@/backup/format';
import { freeCapitalBalance, iisCapital, portfolioSummary, capitalHistorySeries } from '@/state/selectors';

const old = emptyAppData();
const data = {
  ...old,
  iis: {
    opened: '2025-01-01', name: 'Тест',
    valuations: [{ date: '2025-01-03', amount: 450000 }],
    movements: [{ date: '2025-01-02', amount: 400000 }],
    deductions: { 2025: { income: 2500000, used: 100000 } },
  },
  freeCapitalEntries: [{ id: 'mine', amount: 100, currency: 'RUB' as const,
    createdAt: '2025-01-01T12:00:00Z', date: '2025-01-01', comment: 'Личные деньги' }],
};
const payment = { amount: 41000, date: '2026-01-06' };

test('оценка не увеличивает капитал и учитывает прогрессию, год, другие вычеты и нулевой доход', () => {
  expect(estimateRefund(2026, 500000)).toEqual({ base: 400000, estimate: 52000 });
  expect(estimateRefund(2026, 500000, 2500000, 100000)).toEqual({ base: 300000, estimate: 41000 });
  expect(estimateRefund(2026, 500000, 0).estimate).toBe(0);
  expect(estimateRefund(2026, 500000, 100000).estimate).toBe(13000);
  expect(estimateRefund(2026, 500000, 6000000).estimate).toBe(72000);
  expect(estimateRefund(2024, 500000, 2500000).estimate).toBe(52000);
  expect(estimateRefund(2024, 500000, 5100000).estimate).toBe(54000);
  expect(estimateRefund(2026, 500000, 6000000, 400000).estimate).toBe(0);
  expect(iisCapital(data)).toBe(450000);
  expect(freeCapitalBalance(data)).toBe(100);
});

test('переключатель и сумма без года не подменяют годовой доход', () => {
  const params = { ...old.params, incomeOver24: true };
  expect(settingsIncome(params, 2026)).toBeUndefined();
  const income = { amount: 87000, basis: 'monthNet' as const };
  expect(settingsIncome({ ...params, otherIncome: income }, 2026)).toBeUndefined();
  const keyed = { ...params, otherIncome: { ...income, year: 2027 } };
  expect(settingsIncome(keyed, 2026)).toBeUndefined();
  expect(settingsIncome(keyed, 2027)).toBeCloseTo(1200000);
  expect(settingsIncome({ ...keyed, incomeOver24: false }, 2027)).toBeUndefined();
});

test('двойное получение, изменение, отмена и независимые годы', () => {
  const paid = setReceipt(data, 2025, undefined, payment);
  const receipt = paid.freeCapitalEntries[1];
  expect(setReceipt(paid, 2025, undefined, payment)).toBe(paid);
  expect(freeCapitalBalance(paid)).toBe(41100);
  expect(iisCapital(paid)).toBe(iisCapital(data));
  expect(portfolioSummary(paid)).toEqual(portfolioSummary(data));
  expect(capitalHistorySeries(paid, 2, new Date(2026, 0, 6))).toEqual([450100, 491100]);
  const edited = setReceipt(paid, 2025, receipt, { date: '2026-01-07', amount: 40000 });
  expect(edited.freeCapitalEntries[1]).toMatchObject({ id: receipt.id, amount: 40000, date: '2026-01-07' });
  expect(setReceipt(edited, 2025, receipt)).toBe(edited);
  const both = setReceipt(edited, 2026, undefined, payment);
  expect(freeCapitalBalance(both)).toBe(81100);
  const undone = setReceipt(both, 2025, both.freeCapitalEntries[1]);
  expect(freeCapitalBalance(undone)).toBe(41100);
  expect(undone.freeCapitalEntries[0]).toBe(data.freeCapitalEntries[0]);
  expect(setReceipt(undone, 2026, undone.freeCapitalEntries[1])).toEqual(data);
  expect(freeCapitalBalance({ ...paid, settings: { ...paid.settings, defaultCurrency: 'USD' },
    manualRates: { USD: 100 } })).toBe(411);
});

test('старые данные и возвраты проходят импорт, дубли и неверные суммы отклоняются', () => {
  expect(migrate(old).freeCapitalEntries).toEqual([]);
  const paid = setReceipt(data, 2025, undefined, payment);
  const copy = parseBackup(serializeBackup(paid, {})).data;
  expect(copy.iis).toEqual(data.iis);
  expect(copy.freeCapitalEntries).toEqual(paid.freeCapitalEntries);
  expect(setReceipt(copy, 2025, undefined, payment)).toBe(copy);
  const receipt = paid.freeCapitalEntries[1];
  for (const patch of [{ amount: -1 }, { currency: 'USD' }, { date: '2024-01-01' },
    { date: '2099-01-01' }, { iisRefundYear: '2026' }, { id: 'mine' }]) {
    expect(() => parseBackup(JSON.stringify({ ...data, freeCapitalEntries: [
      ...data.freeCapitalEntries, { ...receipt, ...patch },
    ] }))).toThrow();
  }
  expect(() => parseBackup(JSON.stringify({ ...paid, freeCapitalEntries: [receipt, { ...receipt, id: 'dup' }] }))).toThrow();
  expect(() => parseBackup(JSON.stringify({ ...data, iis: { ...data.iis, deductions: { 2025: { used: -1 } } } }))).toThrow();
});
