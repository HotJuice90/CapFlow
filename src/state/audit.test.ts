import { accrualSeries, calculate, keepMovements, payoutBoundaryDates } from '@/calc';
import type { Asset, BalanceAdjustment, FinancialInstrument } from '@/domain/types';
import { emptyAppData, type AppData } from '@/storage/types';
import { migrate } from '@/storage/migrate';
import { historyYear } from './history';
import { analyticsSummary, assetOutcome, calendarEvents, dayContributions, findAssetView, monthlyIncomeForecast, monthlyIncomeHistory, monthlyTaxForecast, payoutDetails, portfolioSummary } from './selectors';
import { taxYear } from './taxYear';

/**
 * Проверка расчётов 0.9.106. Ожидаемые числа посчитаны независимо: день за днём,
 * проценты дня = тело × ставка / 365, без формул приложения.
 */
const params = emptyAppData().params;
const DAY = 86_400_000;
const idx = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8)) / DAY;
const iso = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);

/** Стоимость на утро `to`: ежедневная капитализация или проценты рядом с телом. */
function byDays(
  from: string, to: string, capitalize: boolean,
  moves: Record<string, number> = {}, rates: Record<string, number> = {}, amount = 1_000_000,
): number {
  let body = amount, side = 0, rate = 16;
  for (let n = idx(from); n < idx(to); n++) {
    body += moves[iso(n)] ?? 0;
    rate = rates[iso(n)] ?? rate;
    const income = (body * rate) / 100 / 365;
    if (capitalize) body += income; else side += income;
  }
  return body + side + (moves[to] ?? 0);
}

const savings = (capitalize: boolean): FinancialInstrument => ({
  id: 'i', organizationId: 'o', name: 'Счёт', typeId: 'savings', behavior: 'perpetual',
  capitalization: capitalize ? 'capitalize' : 'none', payoutPeriod: 'daily',
});
const deposit = (over: Partial<FinancialInstrument> = {}): FinancialInstrument => ({
  id: 'i', organizationId: 'o', name: 'Вклад', typeId: 'deposit', behavior: 'term',
  capitalization: 'none', payoutPeriod: 'end', ...over,
});
const base: Asset = {
  id: 'a', instrumentId: 'i', amount: 1_000_000, currency: 'RUB', rate: 16,
  openDate: '2026-02-10', payoutsSince: '2026-02-10', status: 'active',
};
const make = (instrument: FinancialInstrument, assets: Asset[]): AppData => ({
  ...emptyAppData(),
  organizations: [{ id: 'o', name: 'Банк', type: 'Банк', color: '#000000' }],
  instruments: [instrument], assets,
});
/** Как шит «Изменить баланс»: остаток на дату операции плюс движение. */
const move = (a: Asset, i: FinancialInstrument, date: string, delta: number): Asset => {
  const adj: BalanceAdjustment = { id: date, date, amount: calculate(a, i, params, date).balanceNow + delta, kind: 'body' };
  return keepMovements(a, { ...a, balanceAdjustments: [...(a.balanceAdjustments ?? []), adj] }, i);
};
const setNow = (d: string) => jest.useFakeTimers().setSystemTime(new Date(`${d}T12:00:00`));
afterEach(() => { jest.useRealTimers(); });

describe.each([true, false])('операции задним числом, капитализация: %s', (cap) => {
  const i = savings(cap);
  const NOW = '2026-12-20';

  test('пополнение раньше уже записанной операции не пропадает', () => {
    const a = move(move(base, i, '2026-12-10', 50_000), i, '2026-12-01', 100_000);
    const d = calculate(a, i, params, NOW);
    expect(d.currentValue).toBeCloseTo(byDays('2026-02-10', NOW, cap, { '2026-12-01': 100_000, '2026-12-10': 50_000 }), 4);
    expect(d.invested).toBeCloseTo(1_150_000, 4);
  });

  test('удаление старой операции не меняет следующую', () => {
    const two = move(move(base, i, '2026-06-10', 100_000), i, '2026-10-10', 50_000);
    const a = keepMovements(two, { ...two, balanceAdjustments: two.balanceAdjustments!.filter((x) => x.date !== '2026-06-10') }, i);
    const d = calculate(a, i, params, NOW);
    expect(d.invested).toBeCloseTo(1_050_000, 4);
    expect(d.currentValue).toBeCloseTo(byDays('2026-02-10', NOW, cap, { '2026-10-10': 50_000 }), 4);
  });

  test('ставка задним числом: пополнение после неё сохраняет сумму', () => {
    const one = move(base, i, '2026-12-10', 50_000);
    const a = keepMovements(one, { ...one, rateAdjustments: [{ id: 'r', date: '2026-06-10', rate: 10 }] }, i);
    expect(calculate(a, i, params, NOW).currentValue)
      .toBeCloseTo(byDays('2026-02-10', NOW, cap, { '2026-12-10': 50_000 }, { '2026-06-10': 10 }), 4);
  });

  test('правка, не меняющая остатков, возвращает актив как есть; исправление под банк не двигается', () => {
    const one = move(base, i, '2026-12-10', 50_000);
    const renamed = { ...one, title: 'Подушка' };
    expect(keepMovements(one, renamed, i)).toBe(renamed);
    const fixed: Asset = { ...base, balanceAdjustments: [{ id: 'f', date: '2026-10-10', amount: 1_200_000, isCorrection: true }] };
    expect(move(fixed, i, '2026-06-10', 70_000).balanceAdjustments!.find((x) => x.id === 'f')!.amount).toBe(1_200_000);
  });
});

describe('вклад: «придёт» и «за весь срок»', () => {
  const END = '2027-02-10';
  const outcome = (i: FinancialInstrument, a: Asset) => {
    setNow('2026-12-20');
    const data = make(i, [a]);
    return assetOutcome(findAssetView(data, 'a')!, data, '2026-12-20');
  };

  test('видит пополнение и смену ставки', () => {
    const top = outcome(deposit(), move({ ...base, endDate: END }, deposit(), '2026-06-10', 500_000));
    const value = byDays('2026-02-10', END, false, { '2026-06-10': 500_000 });
    // В 2027 из последней выплаты банк удержит 13% превышения.
    expect(top.atMaturity).toBeCloseTo(value - Math.max(0, value - 1_500_000 - 160_000) * 0.13, 4);
    expect(top.termIncome).toBeCloseTo(value - 1_500_000, 4);
    const rate = outcome(deposit(), { ...base, endDate: END, rateAdjustments: [{ id: 'r', date: '2026-06-10', rate: 10 }] });
    expect(rate.atMaturity).toBeCloseTo(byDays('2026-02-10', END, false, {}, { '2026-06-10': 10 }), 4);
  });

  test('видит капитализацию', () => {
    const i = deposit({ capitalization: 'capitalize', payoutPeriod: 'daily' });
    expect(outcome(i, { ...base, endDate: END }).atMaturity).toBeCloseTo(byDays('2026-02-10', END, true), 4);
  });
});

test.each(['daily', 'monthly'] as const)('вклад с капитализацией (%s) после срока не растёт', (payoutPeriod) => {
  const i = deposit({ capitalization: 'capitalize', payoutPeriod });
  const a = { ...base, endDate: '2026-11-15' };
  const [atEnd, later] = accrualSeries(a, i, ['2026-11-15', '2026-12-20']);
  expect(later.currentValue).toBeCloseTo(atEnd.currentValue, 6);
  const d = calculate(a, i, params, '2026-12-20');
  expect(d.currentValue).toBeCloseTo(atEnd.currentValue, 6);
  expect(d.invested + d.earnedSoFar!).toBeCloseTo(d.currentValue, 6);
  expect(d.invested).toBeCloseTo(1_000_000, 6);
  setNow('2026-12-20');
  expect(portfolioSummary(make(i, [a])).workingCapital).toBeCloseTo(atEnd.currentValue, 6);
});

test('календарь помнит закрытые активы: доход и налог месяцев сходятся с историей и годом', () => {
  setNow('2026-12-20');
  const i = savings(false);
  const closed: Asset = { ...base, id: 'c', amount: 3_000_000, status: 'closed', closedDate: '2026-10-15' };
  const data = make(i, [base, closed]);
  const month = (m: number) => monthlyIncomeForecast(data, 2026, m);
  const total = (m: number) => month(m).reduce((s, d) => s + d.total, 0);
  const history = monthlyIncomeHistory(data, 2026).months;
  for (const m of [5, 9, 10]) expect(total(m)).toBeCloseTo(history[m].earned, 4);
  // 14 октября закрытый ещё работает, в день закрытия уже нет; строки дня = сумма дня.
  for (const [d, n] of [[14, 2], [15, 1]] as const) {
    const rows = dayContributions(data, `2026-10-${d}`);
    expect(rows).toHaveLength(n);
    expect(rows.reduce((s, r) => s + r.incomePerDayBase, 0)).toBeCloseTo(month(9)[d - 1].total, 6);
  }
  let tax = 0;
  for (let m = 0; m < 12; m++) tax += monthlyTaxForecast(data, 2026, m);
  expect(tax).toBeCloseTo(taxYear(data, 2026).full.tax, 4);
});

test('«освободится» у закрытого вклада не показываем', () => {
  setNow('2026-12-20');
  const a: Asset = { ...base, endDate: '2026-10-10', status: 'closed', closedDate: '2026-10-20' };
  const ends = monthlyIncomeForecast(make(deposit(), [a]), 2026, 9).flatMap((d) => d.changes).filter((c) => c.kind === 'end');
  expect(ends).toHaveLength(0);
});

describe('прогноз дохода за год у бессрочных', () => {
  test('считает проценты на проценты', () => {
    setNow('2027-01-05');
    const data = make(savings(true), [base]);
    let body = byDays('2026-02-10', '2027-01-01', true);
    let want = 0, held = 0;
    const first = body - byDays('2026-02-10', '2026-12-31', true);
    for (let day = 0; day < 365; day++) {
      const gross = body * 0.16 / 365;
      want += gross;
      const cumulative = Math.max(0, first + want - 160_000) * 0.13;
      body += gross - (cumulative - held);
      held = cumulative;
    }
    expect(analyticsSummary(data).incomePerYear).toBeCloseTo(want, 4);
    expect(historyYear(data, 2027)!.forecast!.earned).toBeCloseTo(want, 4);
  });

  test('видит порог суммы', () => {
    setNow('2027-01-05');
    const a = { ...base, amount: 3_000_000, rateCapAmount: 1_000_000, rateAboveCap: 5 };
    expect(analyticsSummary(make(savings(false), [a])).incomePerYear).toBeCloseTo(260_000, 4);
  });
});

test('вклад от 31-го числа: выплата в последний день короткого месяца, дальше снова 31-го', () => {
  const i = deposit({ payoutPeriod: 'monthly' });
  expect(payoutBoundaryDates({ ...base, openDate: '2026-08-31', endDate: '2027-08-31' }, i, '2027-03-31')).toEqual([
    '2026-09-30', '2026-10-31', '2026-11-30', '2026-12-31', '2027-01-31', '2027-02-28', '2027-03-31',
  ]);
  expect(payoutBoundaryDates({ ...base, openDate: '2026-01-31' }, { ...savings(false), payoutPeriod: 'monthly' }, '2026-03-31'))
    .toEqual(['2026-02-01', '2026-03-01']);
});

test('календарь: день выплаты по графику движка, день окончания без дохода, «освободится» как на карточке', () => {
  setNow('2026-12-20');
  const monthly = make({ ...savings(false), payoutPeriod: 'monthly' }, [base]);
  const payDays = Array.from({ length: 30 }, (_, k) => `2026-11-${String(k + 1).padStart(2, '0')}`)
    .filter((d) => dayContributions(monthly, d)[0].isPayoutDay);
  expect(payDays).toEqual(['2026-11-01']);

  // Лимит съеден другим счётом: раньше календарь вычитал налог, которого банк не удержит.
  const big: Asset = { ...base, id: 'b', instrumentId: 's', amount: 5_000_000 };
  const a: Asset = { ...base, openDate: '2026-06-25', endDate: '2026-12-25' };
  const data: AppData = { ...make(deposit(), [a, big]), instruments: [deposit(), { ...savings(false), id: 's' }] };
  const want = byDays('2026-06-25', '2026-12-25', false);
  expect(assetOutcome(findAssetView(data, 'a')!, data, '2026-12-20').atMaturity).toBeCloseTo(want, 4);
  expect(calendarEvents(data)[0].amount).toBeCloseTo(want, 4);
  const month = monthlyIncomeForecast({ ...data, assets: [a] }, 2026, 11);
  expect(month.flatMap((d) => d.changes).find((c) => c.kind === 'end')!.amount).toBeCloseTo(want, 4);
  expect(month.reduce((s, d) => s + d.total, 0)).toBeCloseTo((1_000_000 * 0.16 * 24) / 365, 4);
});

test.each(['monthly', 'quarterly'] as const)('«вложено» при капитализации (%s) — только свои деньги', (payoutPeriod) => {
  const i = { ...savings(true), payoutPeriod };
  for (const d of ['2026-02-25', '2026-06-29', '2026-12-20']) {
    expect(calculate(base, i, params, d).invested).toBeCloseTo(1_000_000, 6);
  }
  const top = calculate(move(base, i, '2026-06-20', 100_000), i, params, '2026-12-20');
  expect(top.invested).toBeCloseTo(1_100_000, 4);
  const fixed = { ...base, balanceAdjustments: [{ id: 'f', date: '2026-05-20', amount: 1_050_000, isCorrection: true }] };
  const d = calculate(fixed, i, params, '2026-12-20');
  expect(d.invested).toBeCloseTo(1_000_000, 4);
  expect(d.invested + d.accrued).toBeCloseTo(d.currentValue, 4);
});

test('високосный год: 16% с миллиона за год — ровно 160 000', () => {
  const a = { ...base, openDate: '2028-01-01', endDate: '2029-01-01' };
  const d = calculate(a, deposit(), params, '2028-05-01');
  expect(d.incomeTotalTerm).toBeCloseTo(160_000, 6);
  expect(d.incomePerDay * 366).toBeCloseTo(160_000, 6);
});

test('основная валюта не рубль: лимит 2026 года всё равно рублёвый', () => {
  setNow('2026-12-20');
  const rub = migrate(make(savings(false), [{ ...base, amount: 3_000_000 }]));
  const usd: AppData = { ...rub, settings: { ...rub.settings, defaultCurrency: 'USD' } };
  const rate = usd.rates.USD;
  expect(taxYear(rub, 2026).fact.tax).toBeGreaterThan(0);
  expect(taxYear(usd, 2026).fact.tax * rate).toBeCloseTo(taxYear(rub, 2026).fact.tax, 4);
  expect(analyticsSummary(usd).taxYearSelf * rate).toBeCloseTo(analyticsSummary(rub).taxYearSelf, 4);
  expect(monthlyTaxForecast(usd, 2026, 10) * rate).toBeCloseTo(monthlyTaxForecast(rub, 2026, 10), 4);
});

test('выплата в 2027: ноль, пока лимит банка не выбран, а за год — ровно удержанное', () => {
  setNow('2027-12-20');
  const i: FinancialInstrument = { ...savings(false), payoutPeriod: 'monthly' };
  const data = make(i, [{ ...base, amount: 2_000_000 }, { ...base, id: 'b', amount: 1_000_000 }]);
  const taxes = Array.from({ length: 12 }, (_, m) => ['a', 'b']
    .reduce((s, id) => s + payoutDetails(data, id, `2027-${String(m + 1).padStart(2, '0')}-01`)!.tax, 0));
  expect(taxes[0]).toBe(0);
  expect(taxes[11]).toBeGreaterThan(0);
  expect(taxes.reduce((s, x) => s + x, 0)).toBeCloseTo(taxYear(data, 2027).full.withheld, 4);
});

test('«вернулось» у закрытого — факт из кошелька, а не пересчёт', () => {
  setNow('2026-12-20');
  const closed: Asset = { ...base, status: 'closed', closedDate: '2026-10-01' };
  const entry = { id: 'f', date: '2026-10-01', amount: 1_000_000.29, currency: 'RUB' as const, comment: 'Закрытие: Счёт', createdAt: '' };
  const data = migrate({ ...make(savings(false), [closed]), freeCapitalEntries: [entry] });
  expect(assetOutcome(findAssetView(data, 'a')!, data, '2026-10-01').payout).toBe(1_000_000.29);
  // Две одинаковые записи — неоднозначно, не угадываем.
  const twice = migrate({ ...make(savings(false), [closed]), freeCapitalEntries: [entry, { ...entry, id: 'g' }] });
  expect(twice.assets[0].closedPayout).toBeUndefined();
});

test('«придёт» у вклада с выплатой на карту — тело и последняя выплата', () => {
  setNow('2026-12-20');
  const at = (i: FinancialInstrument, over: Partial<Asset> = {}) => {
    const data = make(i, [{ ...base, endDate: '2026-12-31', ...over }]);
    return assetOutcome(findAssetView(data, 'a')!, data, '2026-12-20');
  };
  const day = (1_000_000 * 0.16) / 365;
  const monthly = at(deposit({ payoutPeriod: 'monthly' }));
  expect(monthly.atMaturity).toBeCloseTo(1_000_000 + day * 21, 4); // с 10 по 31 декабря
  expect(monthly.termIncome).toBeCloseTo(day * 324, 4); // весь доход — отдельной строкой
  expect(at(deposit({ payoutPeriod: 'daily' })).atMaturity).toBeCloseTo(1_000_000 + day, 4);
  expect(at(deposit()).atMaturity).toBeCloseTo(1_000_000 + day * 324, 4);
  // Площадка удержит 13% только с последней выплаты.
  expect(at(deposit({ payoutPeriod: 'monthly' }), { taxWithheldByBank: true }).atMaturity)
    .toBeCloseTo(1_000_000 + day * 21 * 0.87, 4);
});

test('31 января → 28 февраля по договорному месяцу, actual/365, без правки фактов', () => {
  const i = deposit({ capitalization: 'capitalize', payoutPeriod: 'monthly' });
  const a = { ...base, openDate: '2026-01-31', payoutsSince: '2026-01-31', amount: 3_000_000, endDate: '2026-05-31' };
  const before = JSON.stringify(a);
  expect(payoutBoundaryDates(a, i, '2026-03-31')).toEqual(['2026-02-28', '2026-03-31']);
  const daily = 0.16 / 365;
  expect(a.amount * (1 + 29 * daily)).toBeCloseTo(3_038_136.99, 2);
  const value = calculate(a, i, params, '2026-03-01').balanceNow;
  expect(value).toBeCloseTo(a.amount * (1 + 28 * daily) * (1 + daily), 6);
  expect(value).toBeCloseTo(3_038_153.13, 2);
  expect(JSON.stringify(a)).toBe(before);
});


test('подтверждённое начисление 2026 и остаток переживают миграцию без пересчёта фактов', () => {
  const a: Asset = { ...base, openDate: '2026-01-31', payoutsSince: '2026-01-31',
    payouts: [{ id: 'old', date: '2026-02-01', action: 'wallet', amount: 421.19 }],
    balanceAdjustments: [{ id: 'fact', date: '2026-03-01', amount: 1_001_337, kind: 'body' }] };
  const data = make(savings(false), [a]);
  const copy = migrate(JSON.parse(JSON.stringify(data)));
  expect(copy.assets[0].payouts).toEqual(a.payouts);
  expect(copy.assets[0].balanceAdjustments).toEqual(a.balanceAdjustments);
  expect(copy.freeCapitalEntries).toHaveLength(0);
});
