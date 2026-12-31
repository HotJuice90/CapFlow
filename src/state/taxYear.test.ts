import type { Asset, FinancialInstrument, Organization, PayoutPeriod } from '@/domain/types';
import { emptyAppData, type AppData } from '@/storage/types';
import {
  analyticsSummary, assetOutcome, buildAssetViews, computeTaxYearRecord, findAssetView,
  monthlyIncomeHistory, monthlyTaxForecast, taxByInstrument, taxByOrganization,
} from './selectors';
import { assetTaxRows, bankTaxRows, taxFreeLimitOf, taxImpact, taxYear, type TaxPoint } from './taxYear';

const org = (id: string): Organization => ({ id, name: `Банк ${id}`, type: 'Банк', color: '#000000' });
const deposit = (orgId: string): FinancialInstrument => ({
  id: `d-${orgId}`, organizationId: orgId, name: 'Вклад', typeId: 'deposit', behavior: 'term', capitalization: 'none',
});
const savings = (orgId: string): FinancialInstrument => ({
  id: `s-${orgId}`, organizationId: orgId, name: 'Счёт', typeId: 'savings', behavior: 'perpetual', capitalization: 'none',
});
const bond: FinancialInstrument = {
  id: 'bond', organizationId: 'B', name: 'ОФЗ', typeId: 'bond', behavior: 'term', capitalization: 'none',
};

/** Вклад на 2027 год внутри года: 365 дней не набрать, поэтому доход задаём суммой. */
const FROM = '2027-01-10';
const TO = '2027-12-10'; // 334 дня
const paying = (id: string, orgId: string, interest: number, over: Partial<Asset> = {}): Asset => ({
  id, instrumentId: `d-${orgId}`, amount: (interest * 365) / 334 / 0.1, currency: 'RUB', rate: 10,
  openDate: FROM, endDate: TO, status: 'active', ...over,
});

const keyRateHistory = [
  { date: '2026-06-22', rate: 14.25 },
  { date: '2025-12-22', rate: 16 },
];
const make = (assets: Asset[], over: Partial<AppData> = {}): AppData => ({
  ...emptyAppData(),
  organizations: ['A', 'B', 'C'].map(org),
  instruments: [...['A', 'B', 'C'].flatMap((o) => [deposit(o), savings(o)]), bond],
  assets,
  keyRateHistory,
  params: { taxRate: 13, keyRate: 14.25, taxFreeLimit: 160_000 },
  ...over,
});
const mid = new Date(2027, 6, 1);

function expectPartsMatch(p: TaxPoint) {
  const rows = [...p.byAsset.values()];
  const banks = rows.filter((r) => !r.platform);
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  expect(sum(banks.map((r) => r.withheld))).toBeCloseTo(p.withheld, 4);
  expect(sum(banks.map((r) => r.toPay))).toBeCloseTo(p.toPay, 4);
  expect(sum(rows.filter((r) => r.platform).map((r) => r.withheld))).toBeCloseTo(p.platform.tax, 4);
  expect(sum([...p.byOrg.values()].map((r) => r.withheld))).toBeCloseTo(p.withheld, 4);
  expect(p.withheld + p.toPay).toBeCloseTo(p.tax, 4);
}

describe('налог 2027: банки и доплата', () => {
  test('два банка по 100 000: никто не удержал, доплата 5 200', () => {
    const { full, dueDate, rates } = taxYear(make([paying('1', 'A', 100_000), paying('2', 'B', 100_000)]), 2027, mid);
    expect(full.paid).toBeCloseTo(200_000, 4);
    expect(full.limit).toBe(160_000);
    expect(full.withheld).toBe(0);
    expect(full.toPay).toBeCloseTo(5_200, 4);
    expect(dueDate).toBe('2028-12-01');
    expect(rates).toEqual([13]);
    expectPartsMatch(full);
  });

  test('два вклада одного банка делят один лимит', () => {
    const { full } = taxYear(make([paying('1', 'A', 100_000), paying('2', 'A', 100_000)]), 2027, mid);
    expect(full.withheld).toBeCloseTo(5_200, 4);
    expect(full.toPay).toBeCloseTo(0, 4);
    expectPartsMatch(full);
  });

  test('зарплата поднимает ступень: банк взял 13%, остальное — доплата', () => {
    const data = make([paying('1', 'A', 300_000), paying('2', 'B', 200_000)]);
    data.params = { ...data.params, incomeOver24: true, otherIncome: { amount: 3_000_000, basis: 'yearGross' } };
    const { full, rates } = taxYear(data, 2027, mid);
    expect(full.withheld).toBeCloseTo(23_400, 4);
    expect(full.toPay).toBeCloseTo(27_600, 4);
    expect(rates).toEqual([15]);
    expectPartsMatch(full);
  });

  test('облигации: 13% со всего, лимит вкладов не занимают', () => {
    const { full } = taxYear(
      make([paying('1', 'A', 150_000), paying('2', 'B', 100_000, { instrumentId: 'bond' })]), 2027, mid);
    expect(full.tax).toBe(0);
    expect(full.platform.income).toBeCloseTo(100_000, 4);
    expect(full.platform.tax).toBeCloseTo(13_000, 4);
    expectPartsMatch(full);
  });

  test('валютный вклад: лимит рублёвый, основная валюта на результат в рублях не влияет', () => {
    const usd = paying('1', 'A', 4_000, { currency: 'USD' });
    const rub = make([usd], { rates: { RUB: 1, USD: 100 } as AppData['rates'] });
    const inUsd = { ...rub, settings: { ...rub.settings, defaultCurrency: 'USD' as const } };
    expect(taxYear(rub, 2027, mid).full.tax).toBeCloseTo(31_200, 4);
    expect(taxYear(inUsd, 2027, mid).full.tax).toBeCloseTo(312, 6);
    expect(taxYear(inUsd, 2027, mid).full.limit).toBeCloseTo(1_600, 6);
    expect(buildAssetViews(rub, mid)[0].derived.tax).toBeCloseTo(312, 6);
  });

  test('факт — только уже выплаченное, прогноз — весь год', () => {
    const data = make([paying('1', 'A', 400_000)]);
    const ty = taxYear(data, 2027, mid);
    expect(ty.fact.paid).toBe(0);
    expect(ty.full.withheld).toBeCloseTo(31_200, 4);
  });
});

describe('переход с 2026 на 2027', () => {
  // 10 млн под 18%: день = 4 931,51 ₽. Срок 2026-07-01 → 2027-02-01.
  const perDay = (10_000_000 * 0.18) / 365;
  const crossing = (payoutPeriod?: PayoutPeriod): Asset => ({
    id: 'x', instrumentId: 'd-A', amount: 10_000_000, currency: 'RUB', rate: 18,
    openDate: '2026-07-01', endDate: '2027-02-01', status: 'active', payoutPeriod,
  });
  const dec = new Date(2026, 11, 21);
  const jan = new Date(2027, 0, 15);

  // Дни, доход за которые выплачен в 2026 и в 2027 году (всего 215).
  test.each<[string, PayoutPeriod | undefined, number, number]>([
    ['ежедневно: 31 декабря банк платит за 30-е, доход за 31-е приходит 1 января', 'daily', 183, 32],
    ['ежемесячно: декабрь приходит 1 января', 'monthly', 153, 62],
    ['в конце срока: всё в 2027', undefined, 0, 215],
  ])('%s', (_name, payout, days26, days27) => {
    const data = make([crossing(payout)]);
    for (const now of [dec, jan]) {
      const y26 = taxYear(data, 2026, now).full;
      const y27 = taxYear(data, 2027, now).full;
      expect(y26.paid).toBeCloseTo(perDay * days26, 2);
      expect(y27.paid).toBeCloseTo(perDay * days27, 2);
      // 2026 — старые правила: банк не удерживает, всё платишь сам.
      expect(y26.withheld).toBe(0);
      expect(y26.toPay).toBeCloseTo(Math.max(0, perDay * days26 - 160_000) * 0.13, 2);
      // 2027 — удерживает банк.
      expect(y27.withheld).toBeCloseTo(Math.max(0, perDay * days27 - 160_000) * 0.13, 2);
      expect(y27.toPay).toBeCloseTo(0, 2);
    }
  });

  test('бессрочный счёт с ежедневной выплатой: один и тот же день не попадает в оба года', () => {
    const acc: Asset = {
      id: 's', instrumentId: 's-A', amount: 10_000_000, currency: 'RUB', rate: 18,
      openDate: '2026-12-01', status: 'active', payoutPeriod: 'daily',
    };
    const data = make([acc]);
    // Выплаты 2…31 декабря — за 1…30 декабря.
    expect(taxYear(data, 2026, jan).full.paid).toBeCloseTo(perDay * 30, 2);
    // Выплаты 1…14 января — за 31 декабря…13 января.
    expect(taxYear(data, 2027, jan).fact.paid).toBeCloseTo(perDay * 14, 2);
  });

  test('налог актива за весь срок = сумма налогов его лет', () => {
    const data = make([crossing('monthly')]);
    const o = assetOutcome(findAssetView(data, 'x', dec)!, data, '2026-12-21', dec);
    const y27 = taxYear(data, 2027, dec).full;
    expect(o.termTax).toBeCloseTo(perDay * 153 * 0.13 + y27.tax, 2);
    // До Нового года — прежний плоский расчёт.
    expect(o.tax).toBeCloseTo(o.earned * 0.13, 6);
  });
});

describe('параметры 2026 года остаются за 2026', () => {
  const acc: Asset = {
    id: 'm', instrumentId: 's-A', amount: 5_000_000, currency: 'RUB', rate: 12, openDate: '2026-01-01', status: 'active',
  };
  const manual = make([acc]);
  manual.params = { taxRate: 15, keyRate: 14.25, taxFreeLimit: 200_000, taxFreeLimitManual: true };

  test.each([[new Date(2026, 11, 21)], [new Date(2027, 2, 1)], [new Date(2028, 2, 1)]])(
    'вписанные руками лимит и ставка: вид из %s', (now) => {
      expect(taxFreeLimitOf(manual, 2026, now)).toBe(200_000);
      expect(taxFreeLimitOf(manual, 2025, new Date(2027, 2, 1))).not.toBe(200_000);
      expect(taxFreeLimitOf(manual, 2027, now)).toBe(160_000);
      if (now.getFullYear() > 2026) {
        expect(taxYear(manual, 2026, now).full.tax).toBeCloseTo((600_000 - 200_000) * 0.15, 2);
        expect(monthlyIncomeHistory(manual, 2026, now).totalTaxSelf).toBeCloseTo(60_000, 2);
      }
    });

  test('запись года берёт тот же лимит, что и экраны', () => {
    const rec = computeTaxYearRecord(manual, 2026);
    expect(rec.taxFreeLimit).toBe(200_000);
    expect(rec.taxToPaySelf).toBeCloseTo(60_000, 2);
  });

  test('поменял ставку 2026 года уже в 2027 — пересчитался 2026, а 2027 с ответом про доход нет', () => {
    const now = new Date(2027, 2, 1);
    const answered = { ...manual, params: { ...manual.params, incomeOver24: false } };
    const changed = { ...answered, params: { ...answered.params, taxRate: 13 } };
    expect(taxYear(changed, 2026, now).full.tax).toBeCloseTo(400_000 * 0.13, 2);
    expect(taxYear(changed, 2027, now).full.tax).toBeCloseTo(taxYear(answered, 2027, now).full.tax, 6);
  });
});

describe('экраны сходятся с налогом года', () => {
  const data = make([
    paying('1', 'A', 300_000, { payoutPeriod: 'monthly' }),
    paying('2', 'B', 250_000),
    paying('3', 'B', 80_000, { instrumentId: 'bond' }),
    { id: '4', instrumentId: 's-C', amount: 3_000_000, currency: 'RUB', rate: 12, openDate: '2026-05-05', status: 'active', payoutPeriod: 'daily' },
    paying('5', 'A', 90_000, { status: 'closed', closedDate: '2027-05-10' }),
  ]);
  const { fact, full } = taxYear(data, 2027, mid);
  const all = (p: TaxPoint) => p.tax + p.platform.tax;

  test('части сходятся с итогом', () => { expectPartsMatch(fact); expectPartsMatch(full); });

  test('двенадцать месяцев истории и календаря = весь год', () => {
    const after = new Date(2028, 0, 1);
    const hist = monthlyIncomeHistory(data, 2027, after);
    const yearly = taxYear(data, 2027, after).full;
    expect(hist.months).toHaveLength(12);
    expect(hist.totalTaxWithLimit).toBeCloseTo(all(yearly), 2);
    expect(hist.totalTaxSelf).toBeCloseTo(yearly.toPay, 2);
    let calendar = 0;
    for (let m = 0; m < 12; m++) calendar += monthlyTaxForecast(data, 2027, m);
    expect(calendar).toBeCloseTo(all(full), 2);
  });

  test('аналитика: факт, прогноз и списки', () => {
    const s = analyticsSummary(data, mid);
    expect(s.taxAccrued).toBeCloseTo(all(fact), 2);
    expect(s.taxAccruedSelf).toBeCloseTo(fact.toPay, 2);
    expect(s.taxYear).toBeCloseTo(all(full), 2);
    expect(s.taxYearGross).toBeCloseTo(all(full), 2);
    expect(s.selfAccrued).toBeCloseTo(fact.paid, 2);
    const sum = (xs: { tax: number }[]) => xs.reduce((a, x) => a + x.tax, 0);
    expect(sum(taxByInstrument(data, mid))).toBeCloseTo(all(full), 2);
    expect(sum(taxByOrganization(data, mid))).toBeCloseTo(all(full), 2);
  });

  test('запись закрытого года = экран; потом курс, доход и ставки ЦБ её не двигают', () => {
    const now = new Date(2028, 1, 1);
    const usd = make([paying('1', 'A', 4_000, { currency: 'USD' })], { rates: { RUB: 1, USD: 100 } as AppData['rates'] });
    const rec = computeTaxYearRecord(usd, 2027);
    expect(rec.taxFreeLimit).toBe(160_000);
    expect(rec.keyRateUsed).toBe(16);
    expect(rec.taxWithheld).toBeCloseTo(31_200, 2);
    const later: AppData = {
      ...usd, taxYearRecords: [rec],
      rates: { RUB: 1, USD: 200 } as AppData['rates'],
      params: { ...usd.params, incomeOver24: true },
      keyRateHistory: [{ date: '2026-01-01', rate: 20 }],
    };
    expect(taxYear(later, 2027, now).full.tax).toBeCloseTo(31_200, 2);
    // А вклад, добавленный задним числом, в закрытом году учитывается.
    const more = { ...later, assets: [...later.assets, paying('2', 'B', 100_000)] };
    expect(taxYear(more, 2027, now).full.tax).toBeCloseTo(44_200, 2);
  });
});

test('2021–2022: проценты по вкладам не облагаются', () => {
  const old: Asset = {
    id: 'o', instrumentId: 's-A', amount: 5_000_000, currency: 'RUB', rate: 12,
    openDate: '2022-01-01', status: 'closed', closedDate: '2022-12-30',
  };
  const { full } = taxYear(make([old]), 2022, mid);
  expect(full.paid).toBeGreaterThan(160_000);
  expect(full.tax).toBe(0);
});

describe('строки для экранов', () => {
  test('по банкам: порядок, суммы, площадка отдельно', () => {
    const data = make([
      paying('1', 'A', 100_000), paying('2', 'B', 300_000), paying('3', 'B', 80_000, { instrumentId: 'bond' }),
    ]);
    const { full } = taxYear(data, 2027, mid);
    const banks = bankTaxRows(data, full);
    expect(banks.map((r) => r.id)).toEqual(['B', 'A']);
    expect(banks[0].paid).toBeCloseTo(300_000, 4);
    expect(banks.reduce((s, r) => s + r.withheld, 0)).toBeCloseTo(full.withheld, 4);
    const all = bankTaxRows(data, full, true);
    expect(all[0].paid).toBeCloseTo(380_000, 4);
    expect(all.reduce((s, r) => s + r.withheld, 0)).toBeCloseTo(full.withheld + full.platform.tax, 4);
  });

  test('карточка: вклад через Новый год — только 2027; до выплаты «удержит», после — «удержал»', () => {
    const a: Asset = {
      id: 'x', instrumentId: 'd-A', amount: 10_000_000, currency: 'RUB', rate: 18,
      openDate: '2026-07-01', endDate: '2027-02-01', status: 'active', payoutPeriod: 'monthly',
    };
    const data = make([a]);
    const [row, ...rest] = assetTaxRows(data, a, deposit('A'), undefined, new Date(2026, 11, 21));
    expect(rest).toHaveLength(0);
    expect(row).toMatchObject({ year: 2027, platform: false, done: false, limitEstimated: false });
    expect(row.withheld).toBeCloseTo(taxYear(data, 2027, mid).full.withheld, 2);
    expect(assetTaxRows(data, a, deposit('A'), undefined, mid)[0].done).toBe(true);
  });

  test('карточка: вклад целиком в 2026 строк нового режима не даёт', () => {
    const a = paying('1', 'A', 100_000, { openDate: '2026-01-10', endDate: '2026-12-10' });
    expect(assetTaxRows(make([a]), a, deposit('A'), undefined, mid)).toEqual([]);
  });

  test('форма: налог нового вклада — прирост, а при правке актив заменяется', () => {
    const first = paying('1', 'A', 100_000);
    const data = make([first]);
    // Лимит уже занят на 100 000: из новых 100 000 облагаются 40 000.
    expect(taxImpact(data, paying('new', 'B', 100_000), deposit('B'), mid).tax).toBeCloseTo(5_200, 2);
    expect(taxImpact(data, paying('1', 'A', 200_000), deposit('A'), mid).tax).toBeCloseTo(5_200, 2);
    const bondImpact = taxImpact(data, paying('new', 'B', 100_000, { instrumentId: 'bond' }), bond, mid);
    expect(bondImpact.tax).toBeCloseTo(13_000, 2);
    expect(bondImpact.paid).toBeCloseTo(100_000, 2);
  });
});

test.each([
  { banks: ['A', 'B'], held: 0, due: 6000 },
  { banks: ['A'], held: 5200, due: 800 },
  { banks: ['A', 'A'], held: 5200, due: 800 },
])('ФНС 2027, прочая база 2,4 млн, банки $banks', ({ banks, held, due }) => {
  const data = make(banks.map((bank, i) => paying(String(i), bank, 200_000 / banks.length)));
  data.params.incomeOver24 = true; // Включает ввод прочего дохода в настройках.
  data.params.otherIncome = { year: 2027, amount: 2_400_000, basis: 'yearGross' };
  const { full } = taxYear(data, 2027, mid);
  expect(full.withheld).toBeCloseTo(held, 5);
  expect(full.toPay).toBeCloseTo(due, 5);
  expect(full.tax).toBeCloseTo(6000, 5);
  expectPartsMatch(full);
});

test('выплата в 2026 остаётся без агентского удержания и со сроком 01.12.2027', () => {
  const data = make([paying('1', 'A', 200_000, { openDate: '2026-01-10', endDate: '2026-12-10' })]);
  const y = taxYear(data, 2026, mid);
  expect(y.dueDate).toBe('2027-12-01');
  expect(y.full.withheld).toBe(0);
  expect(y.full.toPay).toBeCloseTo(5200, 5);
});
