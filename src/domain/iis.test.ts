import { iisResult, validIis, type IisAccount } from './iis';
import { parseBackup, serializeBackup } from '@/backup/format';
import { emptyAppData } from '@/storage/types';
import { migrate } from '@/storage/migrate';
import { capitalHistorySeries, freeCapitalBalance, iisCapital, portfolioSummary, computeTaxYearRecord } from '@/state/selectors';

const iis: IisAccount = {
  name: 'Брокер', opened: '2024-02-29',
  movements: [
    { date: '2024-03-01', amount: 100000 },
    { date: '2025-01-02', amount: 500000 },
    { date: '2025-02-02', amount: -30000 },
  ],
  valuations: [{ date: '2025-02-01', amount: 620000 }, { date: '2025-02-03', amount: 630000 }],
};

test('результат с учётом снятия, годовая база и оценка без взносов', () => {
  expect(iisResult(iis, 2025)).toMatchObject({
    profit: 60000, percent: 10, annual: 500000, base: 400000, minimumDate: '2029-02-28',
  });
  expect(iisResult(iis, 2024).base).toBe(100000);
  expect(iisResult({ ...iis, movements: [] }, 2025)).toMatchObject({ percent: null, base: 0 });
});

test.each([[2024, 5], [2026, 5], [2027, 6], [2028, 7], [2029, 8], [2030, 9], [2031, 10], [2035, 10]])(
  'минимальный срок для %i', (year, years) => {
    expect(iisResult({ ...iis, opened: year + '-03-12' }, year).minimumDate).toBe((year + years) + '-03-12');
  },
);

test('только оценка входит в капитал, без влияния на прогноз и налог', () => {
  const before = emptyAppData();
  const after = { ...before, iis };
  const now = new Date(2025, 1, 3);
  expect(iisCapital(after)).toBe(630000);
  expect(capitalHistorySeries(after, 3, now)).toEqual([620000, 620000, 630000]);
  expect(freeCapitalBalance(after)).toBe(0);
  expect(portfolioSummary(after, now)).toEqual(portfolioSummary(before, now));
  const { id, createdAt, ...tax } = computeTaxYearRecord(before, 2027);
  expect(computeTaxYearRecord(after, 2027)).toMatchObject(tax);
});

test('старое сохранение, экспорт и проверка копии перед импортом', () => {
  const old = emptyAppData();
  const serialized = serializeBackup(old, {});
  expect(parseBackup(serialized).data.iis).toBeUndefined();
  expect(migrate(old).iis).toBeUndefined();
  expect(old).not.toHaveProperty('iis');
  expect(parseBackup(serializeBackup({ ...old, iis }, {})).data.iis).toEqual(iis);
  for (const invalid of [{ ...iis, valuations: [] }, { ...iis, movements: [null] },
    { ...iis, opened: '2024-02-31' }, { ...iis, valuations: [...iis.valuations].reverse() }]) {
    expect(validIis(invalid)).toBe(false);
    expect(() => parseBackup(JSON.stringify({ ...old, iis: invalid }))).toThrow('ИИС-3');
  }
});
