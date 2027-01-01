import type { Asset, FinancialInstrument, Organization } from '@/domain/types';
import { emptyAppData } from '@/storage/types';
import { assetOutcome, findAssetView, idleCapital, computeTaxYearRecord, buildAssetViews, analyticsSummary, assetTimeline, incomeRunRateSeries, capitalHistorySeries, monthlyIncomeHistory, earnedInPeriod, assetYearIncomes, taxByInstrument, nearestEvent, monthlyTaxForecast } from './selectors';
import { accrualSeries, calculate, diffDays } from '@/calc';

const depositInstrument: FinancialInstrument = {
  id: 'i0',
  organizationId: 'o1',
  name: 'Тест-Вклад',
  typeId: 'deposit',
  behavior: 'term',
  capitalization: 'none',
};

const savingsInstrument: FinancialInstrument = {
  id: 'i1',
  organizationId: 'o1',
  name: 'Тест-НС',
  typeId: 'savings',
  behavior: 'perpetual',
  capitalization: 'none',
};

describe('computeTaxYearRecord', () => {
  const asset: Asset = {
    id: 'a1',
    instrumentId: 'i1',
    amount: 5_000_000,
    currency: 'RUB',
    rate: 12,
    openDate: '2025-01-01',
    status: 'active',
  };

  const baseData = {
    ...emptyAppData(),
    instruments: [savingsInstrument],
    assets: [asset],
    keyRateHistory: [{ date: '2020-01-01', rate: 16 }],
  };

  const expectedIncome = 5_000_000 * 0.12 * (diffDays('2025-01-01', '2026-01-01') / 365);

  test('лимит года — по ключевой ставке (1 млн × ставка), а не из текущих настроек', () => {
    const rec = computeTaxYearRecord(baseData, 2025);
    expect(rec.year).toBe(2025);
    expect(rec.keyRateUsed).toBe(16);
    expect(rec.taxFreeLimit).toBeCloseTo(160_000, 2);
  });

  test('доход за год = заработанное с 1 января по 31 декабря включительно', () => {
    const rec = computeTaxYearRecord(baseData, 2025);
    expect(rec.taxableIncome).toBeCloseTo(expectedIncome, 2);
  });

  test('2022 год: проценты по вкладам не облагались вовсе (67-ФЗ)', () => {
    const old = { ...asset, openDate: '2022-01-01' };
    const rec = computeTaxYearRecord({ ...baseData, assets: [old] }, 2022);
    expect(rec.taxableIncome).toBeGreaterThan(160_000); // доход есть, и больше лимита
    expect(rec.taxToPaySelf).toBe(0);
    expect(rec.taxDue).toBe(0);
  });

  test('2022 год: удержанное площадкой освобождение не затрагивает', () => {
    const broker = { ...asset, openDate: '2022-01-01', taxWithheldByBank: true };
    const rec = computeTaxYearRecord({ ...baseData, assets: [broker] }, 2022);
    expect(rec.taxWithheld).toBeGreaterThan(0);
  });

  test('2023 год облагается как обычно', () => {
    const since2023 = { ...asset, openDate: '2023-01-01' };
    const rec = computeTaxYearRecord({ ...baseData, assets: [since2023] }, 2023);
    expect(rec.taxToPaySelf).toBeGreaterThan(0);
  });

  test('без флага «удерживает банк» — весь налог сверх лимита нужно доплатить самому', () => {
    const rec = computeTaxYearRecord(baseData, 2025);
    const expectedTax = (expectedIncome - 160_000) * 0.13;
    expect(rec.taxDue).toBeCloseTo(expectedTax, 2);
    expect(rec.taxWithheld).toBeCloseTo(0, 2);
    expect(rec.taxToPaySelf).toBeCloseTo(expectedTax, 2);
  });

  test('с флагом «удерживает банк» — налог полностью в «удержано», а не «доплатить самому»', () => {
    const withheldData = { ...baseData, assets: [{ ...asset, taxWithheldByBank: true }] };
    const rec = computeTaxYearRecord(withheldData, 2025);
    expect(rec.taxWithheld).toBeCloseTo(rec.taxDue, 2);
    expect(rec.taxToPaySelf).toBeCloseTo(0, 2);
  });

  test('два актива, один с удержанием банком — лимит достаётся только группе «доплатить самому», «удержит банк» считается плоско', () => {
    const asset2: Asset = { ...asset, id: 'a2', amount: 5_000_000, taxWithheldByBank: true };
    const mixedData = { ...baseData, assets: [asset, asset2] };
    const rec = computeTaxYearRecord(mixedData, 2025);
    // «Удержит банк» — свой правовой режим, лимит НЕ достаётся: плоские 13% от всего дохода.
    expect(rec.taxWithheld).toBeCloseTo(expectedIncome * 0.13, 2);
    // «Доплатить самому» — обычный вклад, лимит применяется как всегда.
    expect(rec.taxToPaySelf).toBeCloseTo((expectedIncome - 160_000) * 0.13, 2);
    // При равных доходах групп «удержит банк» платит БОЛЬШЕ (льготы нет) — не поровну.
    expect(rec.taxWithheld).toBeGreaterThan(rec.taxToPaySelf);
    expect(rec.taxWithheld + rec.taxToPaySelf).toBeCloseTo(rec.taxDue, 6);
  });

  test('демо-активы не участвуют в годовой статистике', () => {
    const demoOnly = { ...baseData, assets: [{ ...asset, isDemo: true }] };
    const rec = computeTaxYearRecord(demoOnly, 2025);
    expect(rec.taxableIncome).toBe(0);
    expect(rec.taxDue).toBe(0);
  });
});

describe('assetTimeline — объединённая история баланса и ставки', () => {
  const asset: Asset = {
    id: 'a1', instrumentId: 'i1', amount: 1_000_000, currency: 'RUB', rate: 10,
    openDate: '2025-01-01', status: 'active',
    balanceAdjustments: [{ id: 'b1', date: '2025-03-01', amount: 1_200_000 }],
    rateAdjustments: [{ id: 'r1', date: '2025-02-01', rate: 11 }],
  };

  test('баланс и ставка сливаются в одну ленту, новые сверху', () => {
    const tl = assetTimeline(asset);
    expect(tl.map((e) => e.type)).toEqual(['balance', 'rate', 'open']);
  });

  test('дельта каждой записи — относительно предыдущей точки СВОЕГО типа, а не соседней по дате', () => {
    const tl = assetTimeline(asset);
    const balanceEntry = tl.find((e) => e.type === 'balance');
    const rateEntry = tl.find((e) => e.type === 'rate');
    expect(balanceEntry?.amountDelta).toBe(200_000); // 1 200 000 - 1 000 000 (открытие), не зависит от изменения ставки
    expect(rateEntry?.rateDelta).toBe(1); // 11 - 10 (открытие), не зависит от корректировки баланса
  });
});

describe('incomeRunRateSeries — темп дневного дохода', () => {
  const org: Organization = { id: 'o1', name: 'Тест-Банк', type: 'Банк', color: '#000000' };
  const asset: Asset = {
    id: 'a1',
    instrumentId: 'i1',
    amount: 1_000_000,
    currency: 'RUB',
    rate: 10,
    openDate: '2025-01-01',
    status: 'active',
    balanceAdjustments: [{ id: 'b1', date: '2025-06-15', amount: 2_000_000 }],
    rateAdjustments: [{ id: 'r1', date: '2025-06-20', rate: 20 }],
  };
  const data = {
    ...emptyAppData(),
    organizations: [org],
    instruments: [savingsInstrument],
    assets: [asset],
  };

  test('учитывает пополнение и изменение ставки внутри периода', () => {
    const series = incomeRunRateSeries(data, 31, new Date('2025-07-01'));
    expect(series).toHaveLength(31);
    expect(series[0]).toBeCloseTo((1_000_000 * 0.1) / 365, 4);
    expect(series[series.length - 1]).toBeCloseTo((2_000_000 * 0.2) / 365, 4);
    expect(series[series.length - 1]).toBeGreaterThan(series[0]);
  });
});

describe('analyticsSummary — разбивка налога года на «удержит банк» / «доплатить самому»', () => {
  const org: Organization = { id: 'o1', name: 'Тест-Банк', type: 'Банк', color: '#000000' };
  // Одинаковые по сумме и ставке активы — только одна из них с флагом
  // «удержит банк сам». У этой группы лимит не действует вообще (свой
  // правовой режим) — при равном доходе она платит БОЛЬШЕ, не поровну.
  const withheldAsset: Asset = {
    id: 'a1', instrumentId: 'i1', amount: 5_000_000, currency: 'RUB', rate: 12,
    openDate: '2020-01-01', status: 'active', taxWithheldByBank: true,
  };
  const selfAsset: Asset = { ...withheldAsset, id: 'a2', taxWithheldByBank: false };

  const data = {
    ...emptyAppData(),
    organizations: [org],
    instruments: [savingsInstrument],
    assets: [withheldAsset, selfAsset],
  };

  // До агентского режима обычный банк не удерживает налог с процентов.
  const beforeAgents = new Date(2026, 6, 1);
  test('taxYearWithheld считается плоско (без лимита), taxYearSelf — с лимитом', () => {
    const s = analyticsSummary(data, beforeAgents);
    const annual = 5_000_000 * 0.12; // одинаково у обоих активов
    expect(s.taxYearWithheld).toBeCloseTo(annual * 0.13, 2);
    expect(s.taxYearSelf).toBeCloseTo((annual - 160_000) * 0.13, 2);
    expect(s.taxYearWithheld).toBeGreaterThan(s.taxYearSelf);
    expect(s.taxYearWithheld + s.taxYearSelf).toBeCloseTo(s.taxYear, 6);
  });

  test('без единого актива с флагом — вся сумма года падает в «доплатить самому»', () => {
    const s = analyticsSummary({ ...data, assets: [{ ...selfAsset, id: 'a3' }] }, beforeAgents);
    expect(s.taxYearWithheld).toBeCloseTo(0, 6);
    expect(s.taxYearSelf).toBeCloseTo(s.taxYear, 6);
  });

  test('в 2027 обычный банк удерживает 13% сверх лимита', () => {
    const s = analyticsSummary({ ...data, assets: [selfAsset] }, new Date(2027, 6, 1));
    expect(s.taxYearWithheld).toBeCloseTo((600_000 - 160_000) * 0.13, 2);
    expect(s.taxYearSelf).toBeCloseTo(0, 2);
  });

  /**
   * Факт считается за КАЛЕНДАРНЫЙ год, а не за всю жизнь актива: правило
   * приложения — всё в рамках года, если рядом нет переключателя «Всё время».
   * Активы тут открыты в 2020, но в accrued/selfAccrued попадает только 2025-й.
   */
  test('accrued/selfAccrued — доход за календарный год, а не за всю жизнь актива', () => {
    const now = new Date('2025-07-01');
    const s = analyticsSummary(data, now);
    const daysThisYear = diffDays('2025-01-01', now);
    const expectedEach = 5_000_000 * 0.12 * (daysThisYear / 365);
    // accrued — сумма ОБОИХ активов, selfAccrued — только «доплатить самому».
    expect(s.accrued).toBeCloseTo(expectedEach * 2, 0);
    expect(s.selfAccrued).toBeCloseTo(expectedEach, 0);
  });

  test('taxPaidTotal — сумма реально удержанного налога по всем активам, включая закрытые', () => {
    const withTaxPaid: Asset = {
      ...withheldAsset,
      id: 'a4',
      status: 'closed',
      balanceAdjustments: [
        { id: 'b1', date: '2024-01-01', amount: 5_100_000, taxWithheld: 5_000 },
        { id: 'b2', date: '2024-06-01', amount: 5_200_000, taxWithheld: 3_000 },
      ],
    };
    const s = analyticsSummary({ ...data, assets: [withheldAsset, selfAsset, withTaxPaid] });
    // Закрытый актив не попадает в buildAssetViews, но taxPaidTotal — исторический факт по ВСЕМ активам.
    expect(s.taxPaidTotal).toBeCloseTo(8_000, 2);
  });
});

describe('buildAssetViews — просроченный незакрытый вклад', () => {
  const org: Organization = { id: 'o1', name: 'Тест-Банк', type: 'Банк', color: '#000000' };
  const matured: Asset = {
    id: 'm1',
    instrumentId: 'i0',
    amount: 1_000_000,
    currency: 'RUB',
    rate: 12,
    openDate: '2025-01-01',
    endDate: '2025-06-01',
    status: 'active',
  };
  const dataWithMatured = {
    ...emptyAppData(),
    organizations: [org],
    instruments: [depositInstrument],
    assets: [matured],
  };

  test('срок вышел в ЭТОМ же году — остаётся видимым (просто просрочен)', () => {
    const sameYearNow = new Date('2025-08-01');
    expect(buildAssetViews(dataWithMatured, sameYearNow)).toHaveLength(1);
  });

  test('срок вышел в ПРОШЛОМ году — остаётся в капитале, как и на графике', () => {
    const nextYearNow = new Date('2026-01-15');
    expect(buildAssetViews(dataWithMatured, nextYearNow)).toHaveLength(1);
    expect(idleCapital(dataWithMatured, nextYearNow).count).toBe(1);
    expect(assetYearIncomes(dataWithMatured, nextYearNow)).toEqual([]);
    expect(capitalHistorySeries(dataWithMatured, 'year', nextYearNow).at(-1))
      .toBeCloseTo(buildAssetViews(dataWithMatured, nextYearNow)[0].derived.currentValue, 4);
  });
});

/**
 * Регрессия на реальный баг: часть денег переложили со старого счёта на новый
 * (ставка работала только до 1.5 млн), в приложении СУММУ старого актива
 * поправили в форме, а не снятием. `capitalHistorySeries` считает каждый день
 * от `asset.amount`, поэтому правка суммы переписывает всё прошлое актива:
 * старый «всегда» был меньше, новый добавляет свою сумму со своей даты — и на
 * графике вылезает скачок капитала на ровном месте, хотя деньги просто
 * переложили. Правильная запись того же события — BalanceAdjustment на дату
 * перевода, тогда история остаётся ровной.
 */
describe('capitalHistorySeries: перекладывание денег между активами', () => {
  const base = {
    ...emptyAppData(),
    instruments: [savingsInstrument],
    keyRateHistory: [{ date: '2020-01-01', rate: 16 }],
  };
  // Ставка 0 — убираем начисления, чтобы в серии остался чистый эффект тела.
  const old0: Asset = {
    id: 'old', instrumentId: 'i1', amount: 2_500_000, currency: 'RUB',
    rate: 0, openDate: '2026-06-01', status: 'active',
  };
  const fresh: Asset = {
    id: 'new', instrumentId: 'i1', amount: 1_000_000, currency: 'RUB',
    rate: 0, openDate: '2026-08-10', status: 'active',
  };
  const now = new Date('2026-08-12');

  test('НЕВЕРНО: сумму старого актива переписали задним числом — график даёт ложный скачок', () => {
    const wrong = { ...base, assets: [{ ...old0, amount: 1_500_000 }, fresh] };
    const series = capitalHistorySeries(wrong, 'month', now);
    expect(series[0]).toBeCloseTo(1_500_000, 2);
    expect(series[series.length - 1]).toBeCloseTo(2_500_000, 2);
  });

  test('ВЕРНО: то же событие как BalanceAdjustment на дату перевода — капитал ровный', () => {
    const right = {
      ...base,
      assets: [
        { ...old0, balanceAdjustments: [{ id: 'b1', date: '2026-08-10', amount: 1_500_000 }] },
        fresh,
      ],
    };
    const series = capitalHistorySeries(right, 'month', now);
    // 2.5 млн до перевода и 1.5 + 1.0 после — итог не меняется ни в один день.
    for (const v of series) expect(v).toBeCloseTo(2_500_000, 2);
  });
});

/**
 * Регрессия: снял ровно 100 000, а история показывала −99 359. Причина —
 * BalanceAdjustment.amount это абсолютный баланс, и наивная разница с
 * предыдущей записью впитывает набежавшие за эти дни проценты (на счёте с
 * ежедневной капитализацией — на каждой операции).
 */
describe('assetTimeline: дельта операции = движение денег, а не разница балансов', () => {
  const dailySavings: FinancialInstrument = {
    id: 'i9', organizationId: 'o1', name: 'Ежедневный доход', typeId: 'savings',
    behavior: 'perpetual', capitalization: 'capitalize', payoutPeriod: 'daily',
  };
  const params = emptyAppData().params;
  // 500к под 11.7% с ежедневной капитализацией: к 5 августа тело = 500 641.40,
  // поэтому снятие 100 000 записывается абсолютным балансом 400 641.40.
  const asset: Asset = {
    id: 'a9', instrumentId: 'i9', amount: 500_000, currency: 'RUB', rate: 11.7,
    openDate: '2026-08-01', status: 'active',
    capitalization: 'capitalize', payoutPeriod: 'daily',
    balanceAdjustments: [{ id: 'b1', date: '2026-08-05', amount: 400_641.40 }],
  };

  test('движение = 100 000, а не разница записанных балансов', () => {
    const entry = assetTimeline(asset, dailySavings, params).find((e) => e.id === 'b1');
    expect(entry?.amountDelta).toBeCloseTo(-100_000, 0);
  });

  test('без instrument/params остаётся наивная разница (обратная совместимость)', () => {
    const entry = assetTimeline(asset).find((e) => e.id === 'b1');
    expect(entry?.amountDelta).toBeCloseTo(-99_358.6, 1);
  });

  test('вторая операция считается от баланса с учётом первой, а не от её записи', () => {
    // Баланс на 11 августа берём у самого движка, а не константой: он зависит
    // от ставки и капитализации, и захардкоженное число тихо разъезжается.
    const afterFirst: Asset = { ...asset };
    const balanceOn11 = calculate(afterFirst, dailySavings, params, '2026-08-11', 0).balanceNow;
    const twoOps: Asset = {
      ...asset,
      balanceAdjustments: [
        { id: 'b1', date: '2026-08-05', amount: 400_641.40 },
        { id: 'b2', date: '2026-08-11', amount: balanceOn11 + 100_000 },
      ],
    };
    const entry = assetTimeline(twoOps, dailySavings, params).find((e) => e.id === 'b2');
    expect(entry?.amountDelta).toBeCloseTo(100_000, 6);
  });
});

describe('monthlyIncomeHistory — помесячный доход и налог', () => {
  const savings: FinancialInstrument = {
    id: 'im', organizationId: 'o1', name: 'НС', typeId: 'savings',
    behavior: 'perpetual', capitalization: 'none',
  };
  // 1 200 000 под 10% простых = 120 000/год, ровно 10 000 в месяц при 30/365.
  const asset: Asset = {
    id: 'am', instrumentId: 'im', amount: 1_200_000, currency: 'RUB', rate: 10,
    openDate: '2026-01-01', status: 'active',
  };
  const base = {
    ...emptyAppData(),
    instruments: [savings],
    assets: [asset],
    keyRateHistory: [{ date: '2020-01-01', rate: 16 }],
  };
  const now = new Date('2026-06-15');

  test('месяцы идут только до текущего, последний обрезан сегодняшним днём', () => {
    const r = monthlyIncomeHistory(base, 2026, now);
    expect(r.months.map((m) => m.month)).toEqual([0, 1, 2, 3, 4, 5]);
    // июнь — половина месяца, заметно меньше полного мая
    expect(r.months[5].earned).toBeLessThan(r.months[4].earned);
  });

  test('сумма месяцев равна итогу за период', () => {
    const r = monthlyIncomeHistory(base, 2026, now);
    expect(r.months.reduce((s, m) => s + m.earned, 0)).toBeCloseTo(r.totalEarned, 6);
  });

  test('плоский налог — ставка × доход, без лимита', () => {
    const r = monthlyIncomeHistory(base, 2026, now);
    for (const m of r.months) {
      expect(m.tax).toBeCloseTo(m.earned * (base.params.taxRate / 100), 6);
    }
  });

  /**
   * Лимит один на год, поэтому пока накопленный доход его не превысил, налога
   * нет вовсе — и только потом он начинает набегать. Именно этим taxWithLimit
   * отличается от плоского: помесячно они не совпадают, а по году сходятся.
   */
  test('налог с лимитом: ноль, пока лимит не выбран, дальше растёт', () => {
    const withLimit = { ...base, params: { ...base.params, taxFreeLimit: 25_000 } };
    const r = monthlyIncomeHistory(withLimit, 2026, now);
    expect(r.months[0].taxWithLimit).toBeCloseTo(0, 6);
    expect(r.months[1].taxWithLimit).toBeCloseTo(0, 6);
    expect(r.months[r.months.length - 1].taxWithLimit).toBeGreaterThan(0);
  });

  test('налог с лимитом за год = налог на доход сверх лимита', () => {
    const withLimit = { ...base, params: { ...base.params, taxFreeLimit: 25_000 } };
    const r = monthlyIncomeHistory(withLimit, 2026, now);
    const expected = Math.max(0, r.totalEarned - 25_000) * (withLimit.params.taxRate / 100);
    expect(r.totalTaxWithLimit).toBeCloseTo(expected, 6);
  });

  test('актив с удержанием банком лимит не делит — у него налог плоский', () => {
    const withLimit = {
      ...base,
      params: { ...base.params, taxFreeLimit: 25_000 },
      assets: [{ ...asset, taxWithheldByBank: true }],
    };
    const r = monthlyIncomeHistory(withLimit, 2026, now);
    expect(r.totalTaxWithLimit).toBeCloseTo(r.totalTax, 6);
  });
});

describe('monthlyIncomeHistory — разделение налога по типу', () => {
  const savings: FinancialInstrument = {
    id: 'is', organizationId: 'o1', name: 'НС', typeId: 'savings',
    behavior: 'perpetual', capitalization: 'none',
  };
  const selfPaid: Asset = {
    id: 'aself', instrumentId: 'is', amount: 1_200_000, currency: 'RUB', rate: 10,
    openDate: '2026-01-01', status: 'active',
  };
  const byBank: Asset = { ...selfPaid, id: 'abank', taxWithheldByBank: true };
  const now = new Date('2026-06-15');

  test('удержанный банком и самостоятельный в сумме дают общий налог', () => {
    const d = {
      ...emptyAppData(),
      instruments: [savings],
      assets: [selfPaid, byBank],
      params: { ...emptyAppData().params, taxFreeLimit: 25_000 },
      keyRateHistory: [{ date: '2020-01-01', rate: 16 }],
    };
    const r = monthlyIncomeHistory(d, 2026, now);
    for (const m of r.months) {
      expect(m.taxWithheld + m.taxSelf).toBeCloseTo(m.taxWithLimit, 6);
    }
    expect(r.totalTaxWithheld + r.totalTaxSelf).toBeCloseTo(r.totalTaxWithLimit, 6);
  });

  /** Лимит — льгота только для того, что платишь сам; удержанное банком его не трогает. */
  test('удержанный банком налог лимитом не уменьшается', () => {
    const d = {
      ...emptyAppData(),
      instruments: [savings],
      assets: [byBank],
      params: { ...emptyAppData().params, taxFreeLimit: 1_000_000 },
      keyRateHistory: [{ date: '2020-01-01', rate: 16 }],
    };
    const r = monthlyIncomeHistory(d, 2026, now);
    expect(r.totalTaxSelf).toBeCloseTo(0, 6);
    expect(r.totalTaxWithheld).toBeCloseTo(r.totalEarned * 0.13, 6);
  });

  test('пока лимит не выбран: taxSelf = 0, а taxSelfFlat показывает «было бы»', () => {
    const d = {
      ...emptyAppData(),
      instruments: [savings],
      assets: [selfPaid],
      params: { ...emptyAppData().params, taxFreeLimit: 1_000_000 },
      keyRateHistory: [{ date: '2020-01-01', rate: 16 }],
    };
    const r = monthlyIncomeHistory(d, 2026, now);
    expect(r.totalTaxSelf).toBeCloseTo(0, 6);
    expect(r.months[0].taxSelfFlat).toBeGreaterThan(0);
  });
});

/**
 * Инвариант: помесячный ряд — это разбиение одного и того же отрезка, поэтому
 * сумма месяцев обязана совпадать с earnedInPeriod за тот же период. Ловит
 * несостыковку окон: раньше месяц считался по последнее число, а следующий
 * начинался с первого, и сутки на каждой границе терялись.
 */
describe('monthlyIncomeHistory: сумма месяцев = доход за период', () => {
  const savings: FinancialInstrument = {
    id: 'ii', organizationId: 'o1', name: 'НС', typeId: 'savings',
    behavior: 'perpetual', capitalization: 'capitalize', payoutPeriod: 'daily',
  };
  const now = new Date('2026-08-13');
  const data = {
    ...emptyAppData(),
    instruments: [savings],
    assets: [
      { id: 'x1', instrumentId: 'ii', amount: 3_000_000, currency: 'RUB' as const, rate: 15, openDate: '2026-01-16', status: 'active' as const, capitalization: 'capitalize' as const, payoutPeriod: 'daily' as const },
      { id: 'x2', instrumentId: 'ii', amount: 500_000, currency: 'RUB' as const, rate: 11.5, openDate: '2026-05-04', status: 'active' as const },
    ],
    keyRateHistory: [{ date: '2020-01-01', rate: 16 }],
  };

  test('месяцы стыкуются без потерь на границах', () => {
    const byMonth = monthlyIncomeHistory(data, 2026, now).totalEarned;
    expect(byMonth).toBeCloseTo(earnedInPeriod(data, 'year', now), 6);
  });
});

/**
 * Главный инвариант после сведения к одному источнику: факт из помесячного ряда
 * и факт из подушного ряда — одна и та же величина, посчитанная двумя способами
 * (по месяцам и по активам). Раньше факт и прогноз ходили разными путями и
 * расходились; тест не даёт им разъехаться снова незаметно.
 */
describe('assetYearIncomes и monthlyIncomeHistory считают один и тот же год', () => {
  const savings: FinancialInstrument = {
    id: 'iy', organizationId: 'o1', name: 'НС', typeId: 'savings',
    behavior: 'perpetual', capitalization: 'none',
  };
  const term: FinancialInstrument = {
    id: 'it', organizationId: 'o1', name: 'Вклад', typeId: 'deposit',
    behavior: 'term', capitalization: 'none',
  };
  const now = new Date('2026-08-13');
  const data = {
    ...emptyAppData(),
    instruments: [savings, term],
    assets: [
      { id: 'y1', instrumentId: 'iy', amount: 2_000_000, currency: 'RUB' as const, rate: 12, openDate: '2026-01-10', status: 'active' as const },
      { id: 'y2', instrumentId: 'it', amount: 800_000, currency: 'RUB' as const, rate: 14, openDate: '2026-03-01', endDate: '2026-11-01', status: 'active' as const },
      // закрытый в этом году — раньше его находили через снимки, теперь через closedDate
      { id: 'y3', instrumentId: 'iy', amount: 500_000, currency: 'RUB' as const, rate: 10, openDate: '2026-02-01', status: 'closed' as const, closedDate: '2026-06-15' },
    ],
    keyRateHistory: [{ date: '2020-01-01', rate: 16 }],
  };

  test('сумма фактов по активам = totalEarned помесячного ряда', () => {
    const byAsset = assetYearIncomes(data, now).reduce((s, r) => s + r.fact, 0);
    expect(byAsset).toBeCloseTo(monthlyIncomeHistory(data, 2026, now).totalEarned, 6);
  });

  test('закрытый актив попадает в факт, но не в остаток', () => {
    const closed = assetYearIncomes(data, now).find((r) => r.asset.id === 'y3');
    expect(closed).toBeDefined();
    expect(closed!.fact).toBeGreaterThan(0);
    expect(closed!.remaining).toBeCloseTo(0, 6);
  });

  test('прогноз бессрочного — только оставшаяся часть года, а не полная годовая сумма', () => {
    const perp = assetYearIncomes(data, now).find((r) => r.asset.id === 'y1')!;
    const fullYear = 2_000_000 * 0.12;
    expect(perp.remaining).toBeLessThan(fullYear * 0.5);
    expect(perp.annual).toBeLessThan(fullYear);
  });
});

/**
 * Накопительный, открытый в декабре, за этот год заработает меньше месяца —
 * а не полную годовую сумму, как считалось до 0.8.75.
 */
describe('assetYearIncomes: бессрочный, открытый в конце года', () => {
  const savings: FinancialInstrument = {
    id: 'id1', organizationId: 'o1', name: 'НС', typeId: 'savings',
    behavior: 'perpetual', capitalization: 'none',
  };
  const now = new Date('2026-12-20');
  const data = {
    ...emptyAppData(),
    instruments: [savings],
    assets: [{
      id: 'dec', instrumentId: 'id1', amount: 1_000_000, currency: 'RUB' as const,
      rate: 12, openDate: '2026-12-10', status: 'active' as const,
    }],
    keyRateHistory: [{ date: '2020-01-01', rate: 16 }],
  };

  test('годовой доход = от открытия до конца года, а не за 12 месяцев', () => {
    const r = assetYearIncomes(data, now)[0];
    // 10 дек → 1 янв = 22 дня
    const expected = 1_000_000 * 0.12 * (22 / 365);
    expect(r.annual).toBeCloseTo(expected, 0);
    expect(r.annual).toBeLessThan(1_000_000 * 0.12 * 0.1);
  });

  test('факт — только прожитая часть, остаток — только будущая', () => {
    const r = assetYearIncomes(data, now)[0];
    expect(r.fact).toBeCloseTo(1_000_000 * 0.12 * (10 / 365), 0);   // 10 → 20 дек
    expect(r.remaining).toBeCloseTo(1_000_000 * 0.12 * (12 / 365), 0); // 20 дек → 1 янв
  });
});

/**
 * Факт «на сегодня» показываем ТОЛЬКО у бессрочных. У срочного набежавшее не
 * соответствует ничему реальному: забрать деньги посреди срока без потери
 * процентов нельзя. У бессрочного наоборот — снял в любой день, банк начислил
 * на эту сумму. Поэтому у срочного значима одна цифра, итоговая.
 */
describe('taxByInstrument: факт только у бессрочных', () => {
  const savings: FinancialInstrument = {
    id: 'ip', organizationId: 'o1', name: 'НС', typeId: 'savings',
    behavior: 'perpetual', capitalization: 'none',
  };
  const term: FinancialInstrument = {
    id: 'ipt', organizationId: 'o1', name: 'Вклад', typeId: 'deposit',
    behavior: 'term', capitalization: 'none',
  };
  const now = new Date('2026-08-13');
  const data = {
    ...emptyAppData(),
    instruments: [savings, term],
    assets: [
      { id: 'p1', instrumentId: 'ip', amount: 2_000_000, currency: 'RUB' as const, rate: 12, openDate: '2026-01-10', status: 'active' as const },
      { id: 'p2', instrumentId: 'ipt', amount: 800_000, currency: 'RUB' as const, rate: 14, openDate: '2026-03-01', endDate: '2026-11-01', status: 'active' as const },
    ],
    keyRateHistory: [{ date: '2020-01-01', rate: 16 }],
  };

  test('у срочного факта нет, у бессрочного есть', () => {
    const rows = taxByInstrument(data, now);
    const fixed = rows.find((r) => r.fixed)!;
    const perpetual = rows.find((r) => !r.fixed)!;
    expect(fixed.taxToDate).toBeUndefined();
    expect(perpetual.taxToDate).toBeGreaterThan(0);
  });

  test('у срочного итоговая сумма — за весь срок, и она меньше годовой прикидки', () => {
    const fixed = taxByInstrument(data, now).find((r) => r.fixed)!;
    // срок 1 мар → 1 ноя, то есть 8 месяцев из 12
    const fullYear = 800_000 * 0.14 * 0.13;
    expect(fixed.tax).toBeLessThan(fullYear);
    expect(fixed.tax).toBeGreaterThan(0);
  });

  test('сумма прогнозов списка = прогноз сводки', () => {
    const rows = taxByInstrument(data, now);
    const sumYear = rows.reduce((s, r) => s + r.tax, 0);
    expect(sumYear).toBeCloseTo(analyticsSummary(data, now).taxYearGross, 6);
  });
});;

describe('nearestEvent', () => {
  const now = new Date(2026, 2, 10); // 10 марта 2026

  const base = {
    ...emptyAppData(),
    organizations: [{ id: 'o1', name: 'Тест-Банк', type: 'Банк', color: '#000000' } as Organization],
    instruments: [depositInstrument, savingsInstrument],
    keyRateHistory: [{ date: '2020-01-01', rate: 16 }],
  };

  const savings: Asset = {
    id: 'as1',
    instrumentId: 'i1',
    amount: 1_000_000,
    currency: 'RUB' as const,
    rate: 12,
    openDate: '2026-01-20',
    payoutPeriod: 'monthly' as const,
    status: 'active' as const,
  };

  const deposit: Asset = {
    id: 'ad1',
    instrumentId: 'i0',
    amount: 500_000,
    currency: 'RUB' as const,
    rate: 15,
    openDate: '2025-09-01',
    endDate: '2026-03-15',
    status: 'active' as const,
  };

  it('без срочных активов отдаёт ближайшую выплату', () => {
    const e = nearestEvent({ ...base, assets: [savings] }, now);
    expect(e).not.toBeNull();
    expect(e!.kind).toBe('payout');
    // Накопительный счёт платит ПЕРВОГО числа, а не в годовщину открытия:
    // расчётный период у него — календарный месяц (условия банка).
    expect(e!.date).toBe('2026-04-01');
    expect(e!.daysRemaining).toBe(22);
    // Период 1 мар — 1 апр, сегодня 10 марта: прошло 9 из 31 дня.
    expect(e!.progress).toBeCloseTo(9 / 31, 2);
  });

  it('счета с разными датами открытия платят в один день', () => {
    // Ровно та ошибка, из-за которой второй счёт не было видно в день выплаты:
    // период отсчитывался от открытия, и счёт, открытый 11-го, ждал 11-го.
    const other = { ...savings, id: 'as2', openDate: '2026-01-11' };
    const a = nearestEvent({ ...base, assets: [savings] }, now);
    const b = nearestEvent({ ...base, assets: [other] }, now);
    expect(a!.date).toBe(b!.date);
  });

  it('окончание срока выигрывает, если оно раньше выплаты', () => {
    const e = nearestEvent({ ...base, assets: [savings, deposit] }, now);
    expect(e!.kind).toBe('maturity');
    expect(e!.date).toBe('2026-03-15');
    // Срок 1 сен 2025 — 15 мар 2026, сегодня 10 марта: почти весь позади.
    expect(e!.progress).toBeGreaterThan(0.95);
    expect(e!.progress).toBeLessThanOrEqual(1);
  });

  it('вышедший срок — это событие «просрочено», а не пустота', () => {
    const past = { ...deposit, endDate: '2026-03-01' };
    const e = nearestEvent({ ...base, assets: [past] }, now);
    expect(e!.kind).toBe('overdue');
    expect(e!.date).toBe('2026-03-01');
    expect(e!.daysRemaining).toBe(-9);
    expect(e!.progress).toBe(1);
  });

  it('просроченное важнее будущей выплаты', () => {
    const past = { ...deposit, endDate: '2026-03-01' };
    const e = nearestEvent({ ...base, assets: [savings, past] }, now);
    expect(e!.kind).toBe('overdue');
  });

  it('из нескольких просроченных берём самый давний', () => {
    const older = { ...deposit, id: 'ad2', endDate: '2026-01-10' };
    const past = { ...deposit, endDate: '2026-03-01' };
    const e = nearestEvent({ ...base, assets: [past, older] }, now);
    expect(e!.date).toBe('2026-01-10');
  });

  it('в конце месяца заглядывает в следующий', () => {
    const e = nearestEvent({ ...base, assets: [savings] }, new Date(2026, 2, 25));
    expect(e!.date).toBe('2026-04-01');
  });

  it('без активов — null', () => {
    expect(nearestEvent(base, now)).toBeNull();
  });
});

describe('idleCapital', () => {
  const now = new Date(2026, 8, 26); // 26 сентября 2026
  const org: Organization = { id: 'o1', name: 'Тест-Банк', type: 'Банк', color: '#000000' };
  const base = {
    ...emptyAppData(),
    organizations: [org],
    instruments: [depositInstrument, savingsInstrument],
    keyRateHistory: [{ date: '2020-01-01', rate: 16 }],
  };

  const working: Asset = {
    id: 'aw', instrumentId: 'i1', amount: 1_000_000, currency: 'RUB',
    rate: 12, openDate: '2026-01-01', status: 'active',
  };
  const expired: Asset = {
    id: 'ae', instrumentId: 'i0', amount: 500_000, currency: 'RUB',
    rate: 18, openDate: '2026-01-01', endDate: '2026-08-26', status: 'active',
  };

  it('пустой портфель — простоя нет', () => {
    expect(idleCapital({ ...base, assets: [working] }, now).total).toBe(0);
  });

  it('вклад с вышедшим сроком простаивает целиком, вместе с накопленным', () => {
    const idle = idleCapital({ ...base, assets: [working, expired] }, now);
    expect(idle.count).toBe(1);
    expect(idle.total).toBeGreaterThan(500_000); // тело + то, что успело накапать
    expect(idle.longestDays).toBe(31);
    expect(idle.longestAssetId).toBe('ae');
  });

  it('кошелёк НЕ простаивает — это осознанная копилка', () => {
    const withFree = {
      ...base,
      assets: [working],
      freeCapitalEntries: [
        { id: 'f1', date: '2026-09-01', amount: 200_000, currency: 'RUB' as const, createdAt: '2026-09-01T00:00:00.000Z' },
      ],
    };
    expect(idleCapital(withFree, now).total).toBe(0);
  });

  it('упущенное считается по ставке РАБОТАЮЩЕЙ части портфеля', () => {
    const idle = idleCapital({ ...base, assets: [working, expired] }, now);
    // Работает только накопительный под 12% — по нему и меряем упущенное.
    expect(idle.atRate).toBeCloseTo(12, 1);
    expect(idle.lostPerDay).toBeCloseTo((idle.total * 0.12) / 365, 0);
  });

  it('когда не работает ничего, цена простоя считается по ключевой', () => {
    const allIdle = {
      ...base,
      assets: [expired],
      params: { ...base.params, keyRate: 14 },
    };
    expect(idleCapital(allIdle, now).atRate).toBe(14);
  });
});

describe('assetOutcome', () => {
  // Ровно случай из жизни: «Премиум» в Газпромбанке, 2,5 млн под 11,5% на два
  // месяца, закрыт в дату окончания. Архив показывал по нему «+0 ₽, налог 0».
  const org: Organization = { id: 'o1', name: 'Газпромбанк', type: 'Банк', color: '#000000' };
  const premium: FinancialInstrument = {
    id: 'ip', organizationId: 'o1', name: 'Премиум', typeId: 'deposit',
    behavior: 'term', capitalization: 'none', payoutPeriod: 'monthly',
  };
  const closed: Asset = {
    id: 'ap', instrumentId: 'ip', amount: 2_500_000, currency: 'RUB', rate: 11.5,
    openDate: '2026-06-01', endDate: '2026-08-01', status: 'closed', closedDate: '2026-08-01',
  };
  const base = {
    ...emptyAppData(),
    organizations: [org],
    instruments: [premium],
    params: { taxRate: 13, keyRate: 14, taxFreeLimit: 160_000 },
  };
  const now = new Date(2026, 8, 27);

  it('закрытый: доход и налог на дату закрытия, а не на сегодня', () => {
    const data = { ...base, assets: [closed] };
    const view = findAssetView(data, 'ap', now)!;
    const o = assetOutcome(view, data, '2026-08-01');
    expect(Math.round(o.earned)).toBe(48_048);
    expect(Math.round(o.tax)).toBe(6_246);
    expect(o.days).toBe(61);
    expect(o.invested).toBeCloseTo(2_500_000, 0);
  });

  it('налог платит сам — приходит всё, налог отдельно', () => {
    const data = { ...base, assets: [closed] };
    const o = assetOutcome(findAssetView(data, 'ap', now)!, data, '2026-08-01');
    expect(Math.round(o.payout)).toBe(2_548_048);
  });

  it('налог удерживает площадка — приходит уже за вычетом', () => {
    const data = { ...base, assets: [{ ...closed, taxWithheldByBank: true }] };
    const o = assetOutcome(findAssetView(data, 'ap', now)!, data, '2026-08-01');
    expect(Math.round(o.payout)).toBe(2_548_048 - 6_246);
  });

  it('активный срочный: знает доход за весь срок и что придёт в конце', () => {
    const active = { ...closed, status: 'active' as const, closedDate: undefined };
    const data = { ...base, assets: [active] };
    const o = assetOutcome(findAssetView(data, 'ap', new Date(2026, 6, 1))!, data, '2026-07-01');
    expect(Math.round(o.termIncome!)).toBe(48_048);
    expect(Math.round(o.atMaturity!)).toBe(2_524_418); // тело и последняя выплата, за июль
    expect(o.earned).toBeLessThan(o.termIncome!);
  });
});

describe('monthlyTaxForecast: налог месяца — по выплатам этого месяца', () => {
  const asset: Asset = {
    id: 'mt1',
    instrumentId: 'i0',
    amount: 2_000_000,
    currency: 'RUB',
    rate: 20,
    openDate: '2026-01-01',
    endDate: '2029-01-01',
    status: 'active',
    payoutPeriod: 'monthly',
  };
  const data = {
    ...emptyAppData(),
    instruments: [depositInstrument],
    assets: [asset],
  };
  const rate = data.params.taxRate / 100;
  const limit = data.params.taxFreeLimit;
  const perDay = (2_000_000 * 0.2) / 365;

  test('за год — ставка × (выплачено в году − лимит); декабрь уходит в следующий год', () => {
    let total = 0;
    for (let m = 0; m < 12; m++) total += monthlyTaxForecast(data, 2026, m);
    // Выплаты 1 фев … 1 дек покрывают январь–ноябрь (334 дня).
    expect(total).toBeCloseTo((perDay * 334 - limit) * rate, 2);
  });

  test('в январе выплат ещё не было — налога нет', () => {
    expect(monthlyTaxForecast(data, 2026, 0)).toBe(0);
  });

  test('выплата в конце срока — налог весь в месяце окончания', () => {
    const atEnd = { ...data, assets: [{ ...asset, payoutPeriod: undefined, endDate: '2027-02-01' }] };
    for (let m = 0; m < 12; m++) expect(monthlyTaxForecast(atEnd, 2026, m)).toBe(0);
    const total = perDay * diffDays('2026-01-01', '2027-02-01');
    expect(monthlyTaxForecast(atEnd, 2027, 1)).toBeCloseTo((total - limit) * rate, 2);
  });
});

describe('переход через Новый год: налог по дате выплаты, прогноз = факт', () => {
  // Вклад 2026-07-01 → 2027-02-01, проценты ежемесячно 1-го числа.
  const deposit: Asset = {
    id: 'ny1',
    instrumentId: 'i0',
    amount: 10_000_000,
    currency: 'RUB',
    rate: 18,
    openDate: '2026-07-01',
    endDate: '2027-02-01',
    status: 'active',
    payoutPeriod: 'monthly',
  };
  // Ключевая: в 2026 максимум 21% (лимит 210 000), с ноября — 16%.
  const keyRateHistory = [
    { date: '2025-10-01', rate: 21 },
    { date: '2026-11-01', rate: 16 },
  ];
  const data = {
    ...emptyAppData(),
    organizations: [{ id: 'o1', name: 'Тест-Банк', type: 'Банк', color: '#000000' } as Organization],
    instruments: [depositInstrument],
    assets: [deposit],
    keyRateHistory,
    params: { taxRate: 13, keyRate: 16, taxFreeLimit: 210_000 },
  };
  const janData = { ...data, params: { ...data.params, taxFreeLimit: 160_000 } };
  const nov = new Date(2026, 10, 22);
  const jan = new Date(2027, 0, 15);
  const perDay = (10_000_000 * 0.18) / 365;
  // Выплаты 1 авг … 1 дек — июль–ноябрь (153 дня); 1 янв и 1 фев — декабрь и январь.
  const paid2026 = perDay * 153;
  const paid2027 = perDay * 62;

  test('в ноябре: доход по годам выплат, лимит 2027 — по максимуму 2026', () => {
    const [v] = buildAssetViews(data, nov);
    const [s26, s27] = v.derived.yearSegments!;
    expect(s26.income).toBeCloseTo(paid2026, 2);
    expect(s27.income).toBeCloseTo(paid2027, 2);
    expect(s26.tax).toBeCloseTo((paid2026 - 210_000) * 0.13, 2);
    expect(s27.tax).toBeCloseTo((paid2027 - 210_000) * 0.13, 2);
    expect(s27.limitByCurrentRate).toBe(true);
  });

  test('прогноз 2026 из ноября = годовой налоговый расчёт 2026 (доход и налог)', () => {
    const [v] = buildAssetViews(data, nov);
    const rec = computeTaxYearRecord(janData, 2026);
    expect(rec.taxableIncome).toBeCloseTo(v.derived.yearSegments![0].income, 2);
    expect(rec.taxToPaySelf).toBeCloseTo(v.derived.yearSegments![0].tax!, 2);
  });

  test('аналитика: налоговая база года = сегмент карточки, доход года — по начислению', () => {
    const [row] = assetYearIncomes(data, nov);
    expect(row.taxableAnnual).toBeCloseTo(paid2026, 2);
    expect(row.annual).toBeCloseTo(perDay * 184, 2);
  });

  test('помесячная история 2026: столбики — начисление, налог — по выплатам = годовой расчёт', () => {
    const hist = monthlyIncomeHistory(janData, 2026, jan);
    expect(hist.totalEarned).toBeCloseTo(perDay * 184, 2);
    expect(hist.months.reduce((acc, m) => acc + m.paidSelf, 0)).toBeCloseTo(paid2026, 2);
    // Прошлый год — лимит 2026 из истории (210 000), а не нынешние 160 000.
    expect(hist.totalTaxSelf).toBeCloseTo(computeTaxYearRecord(janData, 2026).taxToPaySelf, 2);
  });

  test('налог месяца в календаре за 2026 в сумме = налог года', () => {
    let total = 0;
    for (let m = 0; m < 12; m++) total += monthlyTaxForecast(data, 2026, m);
    expect(total).toBeCloseTo((paid2026 - 210_000) * 0.13, 2);
  });

  test('в январе: 2026 прошлый (лимит из истории), 2027 текущий (лимит по максимуму 2026)', () => {
    const [v] = buildAssetViews(janData, jan);
    const [s26, s27] = v.derived.yearSegments!;
    expect(s26.past).toBe(true);
    expect(s27.current).toBe(true);
    expect(s27.limitByCurrentRate).toBe(false);
    expect(s26.tax).toBeCloseTo((paid2026 - 210_000) * 0.13, 2);
    expect(s27.tax).toBeCloseTo((paid2027 - 210_000) * 0.13, 2);
  });

  test('доход по годам не зависит от того, когда смотришь', () => {
    const [vNov] = buildAssetViews(data, nov);
    const [vJan] = buildAssetViews(janData, jan);
    vNov.derived.yearSegments!.forEach((seg, i) => {
      expect(vJan.derived.yearSegments![i].income).toBeCloseTo(seg.income, 6);
    });
  });

  test('выплата в конце срока: в 2026 налоговой базы нет, всё в 2027', () => {
    const atEnd = { ...janData, assets: [{ ...deposit, payoutPeriod: undefined }] };
    expect(computeTaxYearRecord(atEnd, 2026).taxableIncome).toBe(0);
    expect(computeTaxYearRecord(atEnd, 2027).taxableIncome).toBeCloseTo(perDay * 215, 2);
    const [v] = buildAssetViews({ ...data, assets: atEnd.assets }, nov);
    expect(v.derived.yearSegments).toBeUndefined();
    expect(v.derived.tax).toBeCloseTo((perDay * 215 - 210_000) * 0.13, 2);
  });

  test('ежедневная выплата: проценты за 31 декабря — в 2027', () => {
    const daily = { ...janData, assets: [{ ...deposit, payoutPeriod: 'daily' as const }] };
    expect(computeTaxYearRecord(daily, 2026).taxableIncome).toBeCloseTo(perDay * 183, 2);
    expect(computeTaxYearRecord(daily, 2027).taxableIncome).toBeCloseTo(perDay * 32, 2);
  });

  test('два вклада через год: каждый год занят только выплатами этого года', () => {
    const second: Asset = { ...deposit, id: 'ny2', amount: 1_000_000, openDate: '2026-09-01', endDate: '2027-03-01' };
    const views = buildAssetViews({ ...data, assets: [deposit, second] }, nov);
    const [s26, s27] = views.find((v) => v.asset.id === 'ny2')!.derived.yearSegments!;
    // Первый вклад уже выбрал лимит 2026 → у второго налог со всей выплаты 2026.
    expect(s26.tax).toBeCloseTo(s26.income * 0.13, 2);
    // Лимит 2027 первый занял на paid2027 (больше 210 000) → у второго налог со всего.
    expect(s27.tax).toBeCloseTo(s27.income * 0.13, 2);
  });
});

describe('две операции в один день: вывел всё и положил обратно', () => {
  const daily: FinancialInstrument = { ...savingsInstrument, payoutPeriod: 'daily' };
  const base: Asset = {
    id: 'sd1', instrumentId: 'i1', amount: 2_000_000, currency: 'RUB', rate: 15,
    openDate: '2026-01-01', status: 'active', payoutPeriod: 'daily',
  };
  const day = '2026-11-26';
  const before = calculate(base, daily, { taxRate: 13, keyRate: 16, taxFreeLimit: 210_000 }, day);
  const params = { taxRate: 13, keyRate: 16, taxFreeLimit: 210_000 };
  // Как сохраняет шит: снятие всего — «процентами», остаток тело − снятое;
  // пополнение — новый остаток тела (после снятия тело 0).
  const asset: Asset = {
    ...base,
    balanceAdjustments: [
      { id: 'w', date: day, amount: before.balanceNow - before.currentValue, kind: 'interest', taxWithheld: 29_790 },
      { id: 't', date: day, amount: 3_000_000, kind: 'body' },
    ],
  };

  test('после обеих операций: вложено ровно 3 000 000, на счёте 3 000 000', () => {
    const [p] = accrualSeries(asset, daily, [day]);
    expect(p.currentValue).toBeCloseTo(3_000_000, 2);
    const d = calculate(asset, daily, params, day);
    expect(d.invested).toBeCloseTo(3_000_000, 2);
  });

  test('на следующий день доход идёт с 3 000 000', () => {
    const d = calculate(asset, daily, params, '2026-11-27');
    expect(d.balanceNow).toBeCloseTo(3_000_000, 2);
    expect(d.incomePerDay).toBeCloseTo((3_000_000 * 0.15) / 365, 2);
    expect(d.invested).toBeCloseTo(3_000_000, 2);
  });

  test('заработанное с открытия не теряется', () => {
    const d = calculate(asset, daily, params, '2026-11-27');
    expect(d.earnedSoFar).toBeGreaterThan(before.currentValue - before.balanceNow);
  });

  test('история показывает обе операции своими суммами', () => {
    const tl = assetTimeline(asset, daily, params).filter((e) => e.type === 'balance');
    const byId = new Map(tl.map((e) => [e.id, e]));
    expect(byId.get('w')?.amountDelta).toBeCloseTo(-before.currentValue, 0);
    expect(byId.get('t')?.amountDelta).toBeCloseTo(3_000_000, 0);
  });
});
