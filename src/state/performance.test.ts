import * as engine from '@/calc/engine';
import type { Asset } from '@/domain/types';
import { emptyAppData } from '@/storage/types';
import { assetOutcome, bankIncomePerDay, buildAssetViews, analyticsSummary, nextFocusEvent, portfolioSummary, portfolioTotals, calendarEvents, eventsToday, upcomingEvents } from './selectors';
import * as taxes from './taxYear';

const now = new Date(2027, 0, 2);
function portfolio() {
  const data = emptyAppData();
  data.organizations = [{ id: 'b', name: 'Банк', type: 'Банк', color: '#333333' }];
  data.instruments = [
    { id: 'd', name: 'Вклад', typeId: 'deposit', organizationId: 'b', behavior: 'term', payoutPeriod: 'end' },
    { id: 's', name: 'Счёт', typeId: 'savings', organizationId: 'b', behavior: 'perpetual',
      payoutPeriod: 'daily', capitalization: 'capitalize' },
  ];
  const base: Asset = { id: '1', instrumentId: 'd', amount: 2_000_000, rate: 15,
    currency: 'RUB', openDate: '2026-06-01', endDate: '2027-02-01', status: 'active' };
  data.assets = [base, { ...base, id: '2', instrumentId: 's', endDate: undefined }];
  return data;
}

afterEach(() => { jest.restoreAllMocks(); });

test('календарь и оба виджета считают только закрытие в срок и делят один расчёт', () => {
  const data = portfolio();
  const view = buildAssetViews(data, now).find(v => v.asset.id === '1')!;
  const expected = assetOutcome(view, data, '2027-01-02', now).atMaturity;
  const held = jest.spyOn(taxes, 'payoutTax');
  const first = calendarEvents(data, now);
  expect(first[0].amount).toEqual(expected);
  first[0].amount = 0;
  upcomingEvents(data, now, 20);
  eventsToday(data, now);
  expect(calendarEvents(data, now)[0].amount).toEqual(expected);
  expect(held.mock.calls.map(call => call[3])).toEqual(['2027-02-01']);
});

test('смена суммы и удаление соседнего вклада сдвигают границу банка без пересчёта ряда счёта', () => {
  const data = portfolio();
  const [term, savings] = data.assets;
  const paid = jest.spyOn(engine, 'paidIncomeSeries');
  const plan = (assets: Asset[]) => taxes.capPlan({ ...data, assets }, savings, 2027, now)![2027];
  const original = plan(data.assets);
  const edited = plan([{ ...term, amount: 500_000 }, savings]);
  const removed = plan([savings]);
  expect(original.day < edited.day && edited.day < removed.day).toBe(true);
  expect(plan(data.assets)).toEqual(original);
  expect(paid.mock.calls.filter(call => call[0] === savings && call[2].length >= 365)).toHaveLength(1);
});

test('дневные состояния учитывают изменение доли удержания, условий и движений, включая переход года', () => {
  const { assets, instruments } = portfolio();
  const a = assets[1], s = instruments[1];
  const dates = ['2026-12-31', '2027-01-01', '2027-01-03', '2027-03-10'];
  const plan = { 2027: { day: '2027-01-02', fraction: 0.5 } };
  const read = (asset = a, instrument = s) => engine.accrualSeries(asset, instrument, dates, plan);
  const before = read();
  expect(engine.accrualSeries(a, s, dates.slice(0, 3), plan)).toEqual(before.slice(0, 3));
  plan[2027].fraction = 1;
  expect(read()).not.toEqual(before);
  // Срез до открытия принудительно идёт старым путём без дневного кеша.
  const changed = { ...a, balanceAdjustments: [{ id: 'm', date: '2027-01-10', amount: 600_000 }],
    rateAdjustments: [{ id: 'r', date: '2027-01-15', rate: 11 }] };
  for (const asset of [a, changed]) {
    for (const instrument of [s, { ...s, payoutPeriod: 'monthly' as const }, s]) {
      const cold = engine.accrualSeries(asset, instrument, ['2026-01-01', ...dates], plan).slice(1);
      expect(read(asset, instrument)).toEqual(cold);
    }
  }
});


test('главная берёт ближайшее событие без расчёта всех погашений, суммы совпадают с полными экранами', () => {
  const data = portfolio();
  for (let i = 3; i <= 9; i++) {
    data.assets.push({ ...data.assets[0], id: String(i), endDate: '2027-0' + i + '-01' });
  }
  const held = jest.spyOn(taxes, 'payoutTax');
  const today = eventsToday(data, now);
  const focus = nextFocusEvent(data, !!today.length, now);
  expect(held.mock.calls).toHaveLength(1);
  expect(focus).toEqual(upcomingEvents(data, now, 20)[0]);
  const totals = portfolioTotals(data, now);
  expect(portfolioSummary(data, now)).toMatchObject(totals);
  expect(analyticsSummary(data, now).selfIncomePerDay).toEqual(bankIncomePerDay(data, now));
  const due = new Date(2027, 1, 1);
  expect(nextFocusEvent(data, true, due)).toEqual(upcomingEvents(data, due, 20)
    .find(e => e.kind === 'overdue' || e.daysRemaining !== 0));
});
