import type { Asset, CalcParams, FinancialInstrument } from '@/domain/types';
import { accrualSeries, calculate, paidIncomeSeries, yearSegments } from './engine';
import { diffDays, daysInYear, isLeapYear } from './dayCount';

const params: CalcParams = { taxRate: 13, taxFreeLimit: 210_000, keyRate: 16 };

const depositInstrument: FinancialInstrument = {
  id: 'i1',
  organizationId: 'o1',
  name: 'Тест-Вклад',
  typeId: 'deposit',
  behavior: 'term',
  capitalization: 'none',
};

const savingsInstrument: FinancialInstrument = {
  id: 'i2',
  organizationId: 'o1',
  name: 'Тест-Накопительный',
  typeId: 'savings',
  behavior: 'perpetual',
  capitalization: 'none',
};

describe('dayCount', () => {
  test('diffDays считает целые дни', () => {
    expect(diffDays('2026-01-01', '2027-01-01')).toBe(365);
    expect(diffDays('2026-07-02', '2027-01-01')).toBe(183);
  });

  test('високосность', () => {
    expect(isLeapYear(2024)).toBe(true);
    expect(isLeapYear(2026)).toBe(false);
    expect(daysInYear('2024-03-01')).toBe(366);
    expect(daysInYear('2026-03-01')).toBe(365);
  });
});

describe('вклад (срочный, простой процент)', () => {
  const asset: Asset = {
    id: 'a1',
    instrumentId: 'i1',
    amount: 1_000_000,
    currency: 'RUB',
    rate: 18,
    openDate: '2026-01-01',
    endDate: '2027-01-01',
    status: 'active',
  };

  test('доход в день ≈ сумма × ставка / дней в году', () => {
    const d = calculate(asset, depositInstrument, params, '2026-07-02');
    expect(d.incomePerDay).toBeCloseTo((1_000_000 * 0.18) / 365, 4);
  });

  test('доход за весь срок = 180 000', () => {
    const d = calculate(asset, depositInstrument, params, '2026-07-02');
    expect(d.incomeTotalTerm).toBeCloseTo(180_000, 2);
  });

  test('уже заработано пропорционально сроку', () => {
    const d = calculate(asset, depositInstrument, params, '2026-07-02');
    expect(d.earnedSoFar).toBeCloseTo(1_000_000 * 0.18 * (182 / 365), 2);
  });

  test('осталось дней и прогресс срока', () => {
    const d = calculate(asset, depositInstrument, params, '2026-07-02');
    expect(d.daysRemaining).toBe(183);
    expect(d.termProgress).toBeCloseTo(182 / 365, 4);
  });

  test('налог по дате выплаты: выплата 1 января 2027 — доход 2027, лимит по текущей ключевой', () => {
    // Выплата в конце срока, 2027-01-01 — по НК это доход 2027 года. Год ещё не
    // начался, поэтому лимит — 1 млн × текущая ключевая 16% = 160 000.
    const d = calculate(asset, depositInstrument, params, '2026-07-02');
    expect(d.tax).toBeCloseTo((180_000 - 160_000) * 0.13, 2);
    expect(d.net).toBeCloseTo(180_000 - (180_000 - 160_000) * 0.13, 2);
  });

  test('когда 2027 наступил — лимит из контекста года, а не из настроек (они про 2026)', () => {
    const d = calculate(asset, depositInstrument, params, '2027-01-01', 0, { limitForYear: { 2027: 170_000 } });
    expect(d.tax).toBeCloseTo((180_000 - 170_000) * 0.13, 2);
  });

  test('премия к ключевой ставке', () => {
    const d = calculate(asset, depositInstrument, params, '2026-07-02');
    expect(d.premiumToKeyRate).toBeCloseTo(2, 6);
  });
});

describe('налог сверх лимита', () => {
  const big: Asset = {
    id: 'a2',
    instrumentId: 'i1',
    amount: 5_000_000,
    currency: 'RUB',
    rate: 18,
    openDate: '2026-01-01',
    endDate: '2027-01-01',
    status: 'active',
  };

  test('доход 900k выплачен 1 января 2027 → налог 13% от (900k − 160k) по текущей ключевой', () => {
    const d = calculate(big, depositInstrument, params, '2026-06-01');
    expect(d.incomeTotalTerm).toBeCloseTo(900_000, 2);
    expect(d.tax).toBeCloseTo((900_000 - 160_000) * 0.13, 2);
  });

  test('срок внутри одного года — лимит этого года из настроек (210k)', () => {
    const inYear: Asset = { ...big, endDate: '2026-12-31' };
    const d = calculate(inYear, depositInstrument, params, '2026-06-01');
    expect(d.tax).toBeCloseTo((d.incomeTotalTerm! - 210_000) * 0.13, 2);
  });
});

describe('лимит, уже занятый другими активами портфеля', () => {
  const asset: Asset = {
    id: 'a4',
    instrumentId: 'i1',
    amount: 1_000_000,
    currency: 'RUB',
    rate: 18,
    openDate: '2026-01-01',
    endDate: '2027-01-01',
    status: 'active',
  };

  test('доход 180k сам по себе < лимита, но лимит года выплаты уже занят → налог не 0', () => {
    // Выплата 2027-01-01 → занятость считается по 2027 году, а не по текущему.
    const d = calculate(asset, depositInstrument, params, '2026-07-02', 210_000, { limitUsedByYear: { 2027: 160_000 } });
    expect(d.tax).toBeCloseTo(180_000 * 0.13, 2);
  });

  test('занятость лимита текущего года на выплату в следующем не влияет', () => {
    const d = calculate(asset, depositInstrument, params, '2026-07-02', 210_000);
    expect(d.tax).toBeCloseTo((180_000 - 160_000) * 0.13, 2);
  });
});

describe('накопительный счёт (бессрочный)', () => {
  const asset: Asset = {
    id: 'a3',
    instrumentId: 'i2',
    amount: 500_000,
    currency: 'RUB',
    rate: 16,
    openDate: '2026-01-01',
    status: 'active',
  };

  test('нет срока, есть прогноз', () => {
    const d = calculate(asset, savingsInstrument, params, '2026-07-01');
    expect(d.daysRemaining).toBeUndefined();
    expect(d.termProgress).toBeUndefined();
    expect(d.forecastNextYear).toBeCloseTo(500_000 * 0.16, 2);
    // Месяц — по факту дней в июле (31), как считают банки, а не /12.
    expect(d.forecastNextMonth).toBeCloseTo(((500_000 * 0.16) / 365) * 31, 2);
  });

  test('с ежедневной капитализацией прогноз считается от подросшего баланса, не от суммы открытия', () => {
    const capitalizing: Asset = { ...asset, capitalization: 'capitalize', payoutPeriod: 'daily' };
    const d = calculate(capitalizing, savingsInstrument, params, '2026-07-01');
    const elapsedDays = 181; // 01.01 → 01.07
    const expectedBalance = 500_000 * Math.pow(1 + 0.16 / 365, elapsedDays);
    expect(d.forecastNextYear).toBeCloseTo(expectedBalance * 0.16, 2);
    expect(d.forecastNextYear).toBeGreaterThan(500_000 * 0.16);
  });
});

describe('корректировки баланса (пополнения/снятия)', () => {
  const asset: Asset = {
    id: 'a4',
    instrumentId: 'i2',
    amount: 500_000,
    currency: 'RUB',
    rate: 12,
    openDate: '2026-01-01',
    status: 'active',
    balanceAdjustments: [{ id: 'b1', date: '2026-04-01', amount: 800_000 }],
  };

  test('простой процент: заработанное считается по сегментам, каждый — от своего баланса', () => {
    const d = calculate(asset, savingsInstrument, params, '2026-07-01');
    const seg1Days = diffDays('2026-01-01', '2026-04-01'); // 90
    const seg2Days = diffDays('2026-04-01', '2026-07-01'); // 91
    const expected =
      500_000 * 0.12 * (seg1Days / 365) +
      800_000 * 0.12 * (seg2Days / 365);
    expect(d.earnedSoFar).toBeCloseTo(expected, 2);
  });

  test('до даты корректировки баланс — старый, после — новый (без «эха» из будущего)', () => {
    const before = calculate(asset, savingsInstrument, params, '2026-02-01');
    expect(before.earnedSoFar).toBeCloseTo(500_000 * 0.12 * (diffDays('2026-01-01', '2026-02-01') / 365), 2);
  });

  test('капитализация после пополнения считается от НОВОГО баланса на дату корректировки, не от суммы открытия', () => {
    const capitalizing: Asset = {
      ...asset,
      capitalization: 'capitalize',
      payoutPeriod: 'daily',
    };
    const d = calculate(capitalizing, savingsInstrument, params, '2026-07-01');
    const daysSinceAdjustment = diffDays('2026-04-01', '2026-07-01'); // 91
    const expectedBalance = 800_000 * Math.pow(1 + 0.12 / 365, daysSinceAdjustment);
    expect(d.forecastNextYear).toBeCloseTo(expectedBalance * 0.12, 2);
    // Контроль: это НЕ то же самое, что если бы 500k капитализировались с открытия все 181 день.
    const naive = 500_000 * Math.pow(1 + 0.12 / 365, diffDays('2026-01-01', '2026-07-01'));
    expect(d.forecastNextYear).not.toBeCloseTo(naive * 0.12, 2);
  });
});

describe('currentValue — честная «стоимость сейчас» без двойного счёта', () => {
  const base: Asset = {
    id: 'a7',
    instrumentId: 'i2',
    amount: 1_000_000,
    currency: 'RUB',
    rate: 12,
    openDate: '2026-01-01',
    status: 'active',
  };

  test('простой %: стоимость = тело + начисленное (проценты лежат рядом с телом)', () => {
    const d = calculate(base, savingsInstrument, params, '2026-07-01');
    expect(d.currentValue).toBeCloseTo(d.balanceNow + d.accrued, 6);
    expect(d.balanceNow).toBe(1_000_000); // тело при простом % не растёт само
  });

  test('капитализация: стоимость = тело (начисленное уже в нём, не считаем дважды)', () => {
    const capitalizing: Asset = { ...base, capitalization: 'capitalize', payoutPeriod: 'daily' };
    const d = calculate(capitalizing, savingsInstrument, params, '2026-07-01');
    expect(d.currentValue).toBeCloseTo(d.balanceNow, 6);
    expect(d.balanceNow).toBeGreaterThan(1_000_000);
  });
});

describe('исправление баланса под факт банка (isCorrection)', () => {
  // Кейс МТС: модель за 90 дней насчитала бы сильно больше, чем банк реально
  // начислил (ставка/капитализация в модели разошлись с реальностью) — юзер
  // ставит isCorrection, и «заработано» должно взять факт, а не формулу.
  const asset: Asset = {
    id: 'a6',
    instrumentId: 'i2',
    amount: 3_000_000,
    currency: 'RUB',
    rate: 15,
    openDate: '2026-01-01',
    capitalization: 'capitalize',
    payoutPeriod: 'daily',
    status: 'active',
    balanceAdjustments: [{ id: 'b1', date: '2026-04-01', amount: 3_008_322, isCorrection: true }],
  };

  test('заработано за отрезок до исправления = факт (новое тело − старое), а не модельная формула', () => {
    const d = calculate(asset, savingsInstrument, params, '2026-04-01');
    expect(d.earnedSoFar).toBeCloseTo(8_322, 2);
    // Контроль: по модели (капитализация 15% за 90 дней) вышло бы в разы больше.
    const modelGrowth = 3_000_000 * (Math.pow(1 + 0.15 / 365, 90) - 1);
    expect(d.earnedSoFar).not.toBeCloseTo(modelGrowth, 0);
  });

  test('тело после исправления = ровно исправленная сумма, дальше растёт от нее', () => {
    const d = calculate(asset, savingsInstrument, params, '2026-04-02');
    const oneDayGrowth = 3_008_322 * (Math.pow(1 + 0.15 / 365, 1) - 1);
    expect(d.balanceNow).toBeCloseTo(3_008_322 + oneDayGrowth, 2);
    expect(d.earnedSoFar).toBeCloseTo(8_322 + oneDayGrowth, 2);
  });

  test('без флага isCorrection та же цифра трактуется как реальное пополнение — доход считается по формуле (регрессия)', () => {
    const notCorrection: Asset = {
      ...asset,
      balanceAdjustments: [{ id: 'b1', date: '2026-04-01', amount: 3_008_322 }],
    };
    const d = calculate(notCorrection, savingsInstrument, params, '2026-04-01');
    const modelGrowth = 3_000_000 * (Math.pow(1 + 0.15 / 365, 90) - 1);
    expect(d.earnedSoFar).toBeCloseTo(modelGrowth, 2);
  });
});

describe('изменения ставки (rateAdjustments)', () => {
  const asset: Asset = {
    id: 'a5',
    instrumentId: 'i2',
    amount: 500_000,
    currency: 'RUB',
    rate: 12,
    openDate: '2026-01-01',
    status: 'active',
    rateAdjustments: [{ id: 'r1', date: '2026-04-01', rate: 15 }],
  };

  test('простой процент: заработанное считается по сегментам, каждый — по своей ставке', () => {
    const d = calculate(asset, savingsInstrument, params, '2026-07-01');
    const seg1Days = diffDays('2026-01-01', '2026-04-01'); // 90
    const seg2Days = diffDays('2026-04-01', '2026-07-01'); // 91
    const expected = 500_000 * 0.12 * (seg1Days / 365) + 500_000 * 0.15 * (seg2Days / 365);
    expect(d.earnedSoFar).toBeCloseTo(expected, 2);
  });

  test('до даты смены ставки — считается по старой (без «эха» из будущего)', () => {
    const before = calculate(asset, savingsInstrument, params, '2026-02-01');
    expect(before.earnedSoFar).toBeCloseTo(500_000 * 0.12 * (diffDays('2026-01-01', '2026-02-01') / 365), 2);
    expect(before.currentRate).toBe(12);
  });

  test('прогноз вперёд считается по НОВОЙ (актуальной) ставке', () => {
    const d = calculate(asset, savingsInstrument, params, '2026-07-01');
    expect(d.currentRate).toBe(15);
    expect(d.forecastNextYear).toBeCloseTo(500_000 * 0.15, 2);
    expect(d.premiumToKeyRate).toBeCloseTo(15 - 16, 6);
  });

  test('капитализация продолжает расти через смену ставки, не сбрасывается', () => {
    const capitalizing: Asset = { ...asset, capitalization: 'capitalize', payoutPeriod: 'daily' };
    const d = calculate(capitalizing, savingsInstrument, params, '2026-07-01');
    const seg1Days = diffDays('2026-01-01', '2026-04-01');
    const afterSeg1 = 500_000 * Math.pow(1 + 0.12 / 365, seg1Days);
    const seg2Days = diffDays('2026-04-01', '2026-07-01');
    const expectedBalance = afterSeg1 * Math.pow(1 + 0.15 / 365, seg2Days);
    expect(d.balanceNow).toBeCloseTo(expectedBalance, 2);
    expect(d.forecastNextYear).toBeCloseTo(expectedBalance * 0.15, 2);
  });

  test('баланс и ставка меняются в разные даты — сегменты режутся по обеим границам сразу', () => {
    const both: Asset = {
      ...asset,
      balanceAdjustments: [{ id: 'b1', date: '2026-05-01', amount: 900_000 }],
    };
    const d = calculate(both, savingsInstrument, params, '2026-07-01');
    const seg1Days = diffDays('2026-01-01', '2026-04-01'); // ставка 12, баланс 500k
    const seg2Days = diffDays('2026-04-01', '2026-05-01'); // ставка сменилась на 15, баланс ещё 500k
    const seg3Days = diffDays('2026-05-01', '2026-07-01'); // ставка 15, баланс уже 900k
    const expected =
      500_000 * 0.12 * (seg1Days / 365) +
      500_000 * 0.15 * (seg2Days / 365) +
      900_000 * 0.15 * (seg3Days / 365);
    expect(d.earnedSoFar).toBeCloseTo(expected, 2);
  });
});

describe('актив, который ещё не открылся', () => {
  const future: Asset = {
    id: 'af',
    instrumentId: 'i1',
    amount: 1_000_000,
    currency: 'RUB',
    rate: 15,
    openDate: '2027-01-01',
    status: 'active',
  };

  test('не приносит дохода до дня открытия', () => {
    const d = calculate(future, savingsInstrument, params, '2026-09-26');
    expect(d.incomePerDay).toBe(0);
    expect(d.incomePerMonth).toBe(0);
    expect(d.earnedSoFar).toBe(0);
  });

  test('в день открытия доход появляется', () => {
    const d = calculate(future, savingsInstrument, params, '2027-01-01');
    expect(d.incomePerDay).toBeCloseTo((1_000_000 * 0.15) / 365, 4);
  });
});

describe('accrualSeries', () => {
  const daily: FinancialInstrument = { ...savingsInstrument, capitalization: 'capitalize' };
  const asset: Asset = {
    id: 'as',
    instrumentId: 'i1',
    amount: 1_000_000,
    currency: 'RUB',
    rate: 15,
    openDate: '2024-01-01',
    payoutPeriod: 'daily',
    status: 'active',
    balanceAdjustments: [{ id: 'b1', date: '2024-06-01', amount: 1_300_000 }],
    rateAdjustments: [{ id: 'r1', date: '2024-09-01', rate: 12 }],
  };

  const dates = ['2024-03-15', '2024-07-20', '2025-01-01', '2026-02-02'];

  test('даёт ровно то же, что calculate на каждую дату по отдельности', () => {
    const series = accrualSeries(asset, daily, dates);
    dates.forEach((d, i) => {
      const one = calculate(asset, daily, params, d);
      expect(series[i].accrued).toBeCloseTo(one.accrued, 6);
      expect(series[i].balanceNow).toBeCloseTo(one.balanceNow, 6);
      expect(series[i].currentValue).toBeCloseTo(one.currentValue, 6);
      expect(series[i].incomePerDay).toBeCloseTo(one.incomePerDay, 6);
    });
  });

  test('то же для простого процента и для срочного вклада после окончания', () => {
    const term: Asset = { ...asset, endDate: '2025-01-01', balanceAdjustments: undefined, rateAdjustments: undefined };
    const series = accrualSeries(term, depositInstrument, dates);
    dates.forEach((d, i) => {
      const one = calculate(term, depositInstrument, params, d);
      expect(series[i].accrued).toBeCloseTo(one.accrued, 6);
      expect(series[i].currentValue).toBeCloseTo(one.currentValue, 6);
    });
  });

  test('повторяющиеся даты в выборке не сдвигают результат', () => {
    const withRepeats = ['2024-03-15', '2024-03-15', '2025-01-01'];
    const series = accrualSeries(asset, daily, withRepeats);
    expect(series).toHaveLength(3);
    expect(series[0].accrued).toBeCloseTo(series[1].accrued, 9);
  });
});

describe('вклад с вышедшим сроком', () => {
  const matured: Asset = {
    id: 'am',
    instrumentId: 'i0',
    amount: 1_000_000,
    currency: 'RUB',
    rate: 18,
    openDate: '2026-01-01',
    endDate: '2026-08-26',
    status: 'active',
  };

  test('после окончания срока не приносит ни рубля в день', () => {
    const d = calculate(matured, depositInstrument, params, '2026-09-26');
    expect(d.incomePerDay).toBe(0);
    expect(d.incomePerMonth).toBe(0);
  });

  test('накопленное при этом не пропадает и не растёт', () => {
    const atEnd = calculate(matured, depositInstrument, params, '2026-08-26');
    const later = calculate(matured, depositInstrument, params, '2026-09-26');
    expect(later.accrued).toBeCloseTo(atEnd.accrued, 6);
    expect(later.accrued).toBeGreaterThan(0);
  });

  test('последний оплачиваемый день — накануне окончания, за сам день окончания банк не платит', () => {
    expect(calculate(matured, depositInstrument, params, '2026-08-25').incomePerDay).toBeGreaterThan(0);
    expect(calculate(matured, depositInstrument, params, '2026-08-26').incomePerDay).toBe(0);
  });
});

describe('порог суммы и ставка сверх него', () => {
  // Пример прямо из условий ГПБ «Лояльный»: надбавка действует на остаток до
  // 1,5 млн, всё что выше — по базовой ставке без надбавки.
  const base: Asset = {
    id: 'a-tier',
    instrumentId: 'i2',
    amount: 2_000_000,
    currency: 'RUB',
    rate: 13.5,
    openDate: '2026-01-01',
    status: 'active',
    rateCapAmount: 1_500_000,
    rateAboveCap: 7,
  };

  test('доход делится по ставкам: до порога — своя, сверх — базовая', () => {
    const d = calculate(base, savingsInstrument, params, '2027-01-01');
    // 1 500 000 × 13,5% + 500 000 × 7% = 202 500 + 35 000
    expect(d.accrued).toBeCloseTo(237_500, 0);
  });

  test('без порога считается по одной ставке на весь остаток', () => {
    const { rateCapAmount, rateAboveCap, ...flat } = base;
    const d = calculate(flat as Asset, savingsInstrument, params, '2027-01-01');
    expect(d.accrued).toBeCloseTo(270_000, 0);
  });

  test('остаток ниже порога — ступенька ни на что не влияет', () => {
    const small = { ...base, amount: 1_000_000 };
    const withTier = calculate(small, savingsInstrument, params, '2027-01-01');
    const { rateCapAmount, rateAboveCap, ...flat } = small;
    const without = calculate(flat as Asset, savingsInstrument, params, '2027-01-01');
    expect(withTier.accrued).toBeCloseTo(without.accrued, 6);
  });

  test('дневной доход тоже учитывает ступеньку', () => {
    const d = calculate(base, savingsInstrument, params, '2026-06-01');
    expect(d.incomePerDay).toBeCloseTo(237_500 / 365, 2);
  });

  test('accrualSeries совпадает с calculate при ступеньке', () => {
    const [pt] = accrualSeries(base, savingsInstrument, ['2027-01-01']);
    const d = calculate(base, savingsInstrument, params, '2027-01-01');
    expect(pt.accrued).toBeCloseTo(d.accrued, 6);
    expect(pt.incomePerDay).toBeCloseTo(d.incomePerDay, 6);
  });

  test('ступенька работает и при капитализации', () => {
    const cap = { ...base, capitalization: 'capitalize' as const };
    const d = calculate(cap, savingsInstrument, params, '2027-01-01');
    // С капитализацией доход больше простого, но меньше, чем без порога.
    const { rateCapAmount, rateAboveCap, ...flat } = cap;
    const without = calculate(flat as Asset, savingsInstrument, params, '2027-01-01');
    expect(d.accrued).toBeGreaterThan(237_500);
    expect(d.accrued).toBeLessThan(without.accrued);
  });
});

describe('выплаты процентов: оставить или забрать', () => {
  const account: Asset = {
    id: 'a-pay',
    instrumentId: 'i2',
    amount: 1_000_000,
    currency: 'RUB',
    rate: 12,
    openDate: '2026-01-01',
    status: 'active',
    payoutPeriod: 'monthly',
  };

  test('по умолчанию выплата ложится в тело и дальше приносит доход', () => {
    const d = calculate(account, savingsInstrument, params, '2027-01-01');
    // Ежемесячное присоединение даёт чуть больше простого процента.
    expect(d.accrued).toBeGreaterThan(120_000);
    expect(d.accrued).toBeLessThan(127_000);
    // Тело выросло на оставленные проценты, а «вложено» осталось своим.
    expect(d.balanceNow).toBeGreaterThan(1_000_000);
    expect(d.invested).toBeCloseTo(1_000_000, 0);
  });

  test('«с этой даты» не даёт пересчитать прошлое', () => {
    const since = { ...account, payoutsSince: '2027-01-01' };
    const d = calculate(since, savingsInstrument, params, '2027-01-01');
    // Весь прошлый год считался простым процентом, как и раньше, — включение
    // правила его не переписало.
    expect(d.accrued).toBeCloseTo(120_000, 0);
    const def = calculate(account, savingsInstrument, params, '2027-01-01');
    expect(d.accrued).toBeLessThan(def.accrued);
  });

  test('первая выплата после включения — только за свой период, не весь хвост', () => {
    const since = { ...account, payoutsSince: '2027-01-01' };
    const d = calculate(since, savingsInstrument, params, '2027-01-01');
    // В тело легла выплата за декабрь (месяц), а не накопленное за весь год.
    const added = d.balanceNow - 1_000_000;
    expect(added).toBeGreaterThan(9_000);
    expect(added).toBeLessThan(11_000);
  });

  test('забранное в кошелёк уходит из актива и не удваивается', () => {
    const withdrawn: Asset = {
      ...account,
      payouts: [{ id: 'p1', date: '2026-02-01', action: 'wallet', amount: 10_191.78 }],
    };
    const d = calculate(withdrawn, savingsInstrument, params, '2026-02-01');
    // Доход за всю жизнь остаётся фактом, а вот в активе его уже нет.
    expect(d.accrued).toBeCloseTo(10_191.78, 1);
    expect(d.currentValue).toBeCloseTo(1_000_000, 1);
    expect(d.balanceNow).toBeCloseTo(1_000_000, 6);
    expect(d.invested).toBeCloseTo(1_000_000, 1);
  });

  test('после забора в кошелёк тело не сползает — процент идёт с той же базы', () => {
    const withdrawn: Asset = {
      ...account,
      payouts: [{ id: 'p1', date: '2026-02-01', action: 'wallet', amount: 10_191.78 }],
    };
    const plain = calculate(account, savingsInstrument, params, '2026-02-01');
    const taken = calculate(withdrawn, savingsInstrument, params, '2026-02-01');
    // Тело одно и то же: «оставить» его подняло бы, «в кошелёк» — нет.
    expect(taken.balanceNow).toBeLessThan(plain.balanceNow);
    expect(taken.balanceNow).toBeCloseTo(1_000_000, 6);
  });

  test('у срочного вклада выплата уходит с него — поведение не меняется', () => {
    const term: Asset = {
      ...account,
      id: 'a-term',
      instrumentId: 'i1',
      endDate: '2027-01-01',
    };
    const d = calculate(term, depositInstrument, params, '2027-01-01');
    expect(d.accrued).toBeCloseTo(120_000, 0);
    expect(d.balanceNow).toBeCloseTo(1_000_000, 6);
  });

  test('accrualSeries видит выплаты так же, как calculate', () => {
    const [pt] = accrualSeries(account, savingsInstrument, ['2027-01-01']);
    const d = calculate(account, savingsInstrument, params, '2027-01-01');
    expect(pt.accrued).toBeCloseTo(d.accrued, 6);
    expect(pt.currentValue).toBeCloseTo(d.currentValue, 6);
  });
});

describe('годовые сегменты: доход года по дате ВЫПЛАТЫ (НК)', () => {
  // 2026-07-01 → 2027-02-01: 215 дней, 184 в 2026 и 31 в 2027 по начислению.
  const base: Asset = {
    id: 'ys1',
    instrumentId: 'i1',
    amount: 1_000_000,
    currency: 'RUB',
    rate: 18,
    openDate: '2026-07-01',
    endDate: '2027-02-01',
    status: 'active',
  };
  const now = '2026-11-21';
  const termDays = diffDays(base.openDate, base.endDate!);
  const perDay = (1_000_000 * 0.18) / 365;
  const segs = (a: Asset) => yearSegments(a, depositInstrument, { from: a.openDate, to: a.endDate! }, now);
  const sum = (xs: { income: number }[]) => xs.reduce((acc, x) => acc + x.income, 0);

  test('выплата в конце срока: весь доход — в год окончания, разбивки нет', () => {
    const s = segs(base);
    expect(s[0].income).toBe(0);
    expect(s[1].income).toBeCloseTo(perDay * termDays, 4);
    const d = calculate(base, depositInstrument, params, now);
    expect(d.yearSegments).toBeUndefined();
  });

  test('ежемесячно: декабрьские проценты приходят 1 января — в 2027', () => {
    const monthly: Asset = { ...base, payoutPeriod: 'monthly' };
    const [s26, s27] = segs(monthly);
    // Выплаты 1 авг … 1 дек покрывают июль–ноябрь (153 дня); 1 янв и 1 фев — дек и янв.
    expect(s26.income).toBeCloseTo(perDay * 153, 4);
    expect(s27.income).toBeCloseTo(perDay * 62, 4);
    expect(sum([s26, s27])).toBeCloseTo(perDay * termDays, 4);
  });

  test('ежедневно: проценты за 31 декабря выплачены 1 января — в 2027', () => {
    const daily: Asset = { ...base, payoutPeriod: 'daily' };
    const [s26, s27] = segs(daily);
    // 2026: выплаты 2 июля … 31 декабря покрывают 1 июля … 30 декабря (183 дня).
    expect(s26.income).toBeCloseTo(perDay * 183, 4);
    expect(s27.income).toBeCloseTo(perDay * 32, 4);
  });

  test('окна стыкуются: последнее включает день окончания (выплата в этот день)', () => {
    const s = segs({ ...base, payoutPeriod: 'monthly' });
    expect(s.map((x) => [x.year, x.from, x.to])).toEqual([
      [2026, '2026-07-01', '2027-01-01'],
      [2027, '2027-01-01', '2027-02-02'],
    ]);
    expect(s[0].current).toBe(true);
    expect(s[1].past || s[1].current).toBe(false);
  });

  test('простой процент: сумма выплат по годам = incomeTotalTerm, сам он не изменился', () => {
    const monthly: Asset = { ...base, payoutPeriod: 'monthly' };
    const d = calculate(monthly, depositInstrument, params, now);
    expect(d.yearSegments).toHaveLength(2);
    expect(d.incomeTotalTerm).toBeCloseTo(perDay * termDays, 6);
    expect(sum(d.yearSegments!)).toBeCloseTo(d.incomeTotalTerm!, 4);
  });

  test('капитализация: сумма по годам = начислено к концу срока = incomeTotalTerm, с процентами на проценты', () => {
    const cap: Asset = { ...base, capitalization: 'capitalize', payoutPeriod: 'monthly' };
    const d = calculate(cap, depositInstrument, params, now);
    const [atEnd] = accrualSeries(cap, depositInstrument, [cap.endDate!]);
    expect(sum(d.yearSegments!)).toBeCloseTo(atEnd.accrued, 4);
    expect(d.incomeTotalTerm).toBeCloseTo(atEnd.accrued, 6);
    expect(d.incomeTotalTerm!).toBeGreaterThan(perDay * termDays);
  });

  test('налог режется по годам выплат: свой доход и свой лимит у каждого года', () => {
    const big: Asset = { ...base, amount: 10_000_000, payoutPeriod: 'monthly' };
    const d = calculate(big, depositInstrument, params, now);
    const [y26, y27] = d.yearSegments!;
    expect(y26.tax).toBeCloseTo(Math.max(0, y26.income - 210_000) * 0.13, 4);
    expect(y26.limitByCurrentRate).toBe(false);
    expect(y27.tax).toBeCloseTo(Math.max(0, y27.income - 160_000) * 0.13, 4);
    expect(y27.limitByCurrentRate).toBe(true);
    expect(d.tax).toBeCloseTo((y26.tax ?? 0) + (y27.tax ?? 0), 4);
  });

  test('paidIncomeSeries: закрытие выплачивает всё начисленное в день закрытия', () => {
    const savings: Asset = {
      id: 'ps1', instrumentId: 'i2', amount: 1_000_000, currency: 'RUB', rate: 18,
      openDate: '2026-01-01', status: 'closed',
    };
    const m = { ...savingsInstrument, payoutPeriod: 'monthly' as const };
    const [beforeClose, afterClose] = paidIncomeSeries(savings, m, ['2026-03-10', '2026-04-01'], '2026-03-15');
    // К 10 марта выплачены январь и февраль (1 фев, 1 мар), 15 марта — остаток.
    const [at1Mar, atClose] = accrualSeries(savings, m, ['2026-03-01', '2026-03-15']);
    expect(beforeClose).toBeCloseTo(at1Mar.accrued, 6);
    expect(afterClose).toBeCloseTo(atClose.accrued, 6);
  });
});

describe('вывод всего со счёта: тело + проценты на счёте', () => {
  // НС с ежедневной выплатой без капитализации: проценты ложатся на счёт рядом
  // с телом. «Сейчас на счёте» = тело + эти проценты.
  const daily: FinancialInstrument = { ...savingsInstrument, payoutPeriod: 'daily' };
  const base: Asset = {
    id: 'wa1', instrumentId: 'i2', amount: 2_000_000, currency: 'RUB', rate: 15,
    openDate: '2026-01-01', status: 'active', payoutPeriod: 'daily',
  };
  const day = '2026-07-01';
  const before = calculate(base, daily, params, day);

  test('проценты на счёте есть: «на счёте» больше тела', () => {
    expect(before.currentValue).toBeGreaterThan(before.balanceNow + 1);
  });

  test('снятие всей суммы «на счёте» (больше тела) обнуляет актив', () => {
    const all = before.currentValue;
    const withdrawn: Asset = {
      ...base,
      // Как сохраняет шит: amount = тело − снятое (уходит в минус), kind 'interest'.
      balanceAdjustments: [{ id: 'w', date: day, amount: before.balanceNow - all, kind: 'interest' }],
    };
    const after = calculate(withdrawn, daily, params, '2026-07-02');
    expect(after.currentValue).toBeCloseTo(0, 2);
    expect(after.balanceNow).toBeCloseTo(0, 2);
  });

  test('вывел всё и в тот же день положил ровно X — одна нетто-операция оставляет на счёте X', () => {
    const target = 2_000_000 + 10_000; // положил обратно ровную сумму
    const net = before.currentValue - target;
    const adjusted: Asset = {
      ...base,
      balanceAdjustments: [{ id: 'n', date: day, amount: before.balanceNow - net, kind: 'interest' }],
    };
    const [p] = accrualSeries(adjusted, daily, [day]);
    // Снимок на сам день операции — до начисления за этот день.
    expect(p.currentValue).toBeCloseTo(target, 2);
  });
});
