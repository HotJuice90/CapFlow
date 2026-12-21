import type { Asset, CalcParams, FinancialInstrument } from '@/domain/types';
import { bankWithheld, grossFromNet, interestTax, isPlatformTaxed, ndfl, ndflRatesBetween, otherIncomeOf } from './ndfl';

const LIMIT = 160_000;

describe('шкала НДФЛ', () => {
  test.each([
    [0, 0], [2_400_000, 312_000], [5_000_000, 702_000], [20_000_000, 3_402_000], [50_000_000, 9_402_000],
  ])('налог с %d = %d', (income, tax) => {
    expect(ndfl(income)).toBeCloseTo(tax, 6);
  });

  test('доход по сумме «на руки» — обратная функция на всех ступенях', () => {
    expect(grossFromNet(1_800_000)).toBeCloseTo(2_068_965.52, 2);
    for (const x of [1, 100_000, 2_400_000, 2_400_001, 4_000_000, 5_000_000, 12_000_000, 30_000_000, 80_000_000]) {
      expect(grossFromNet(x - ndfl(x))).toBeCloseTo(x, 4);
    }
    expect(grossFromNet(0)).toBe(0);
  });

  test('задетые ставки', () => {
    expect(ndflRatesBetween(0, 100_000)).toEqual([13]);
    expect(ndflRatesBetween(2_300_000, 2_540_000)).toEqual([13, 15]);
    expect(ndflRatesBetween(2_400_000, 2_500_000)).toEqual([15]);
    expect(ndflRatesBetween(2_400_000, 2_400_000)).toEqual([15]);
    expect(ndflRatesBetween(0, 2_400_000)).toEqual([13]);
  });
});

describe('налог на проценты и удержание банка, 2027', () => {
  test.each([
    [[100_000, 100_000], 0, 5_200, 0],
    [[100_000, 100_000, 100_000], 0, 18_200, 0],
    [[400_000], 0, 31_200, 31_200],
    [[400_000], 2_300_000, 34_000, 31_200],
    [[300_000, 200_000], 3_000_000, 51_000, 23_400],
    [[400_000], 6_000_000, 43_200, 31_200],
    [[3_000_000], 0, 378_000, 369_200],
    [[150_000], 0, 0, 0],
  ])('%j при прочем доходе %d', (banks, other, tax, withheld) => {
    const paid = banks.reduce((a, b) => a + b, 0);
    expect(interestTax(paid, LIMIT, other)).toBeCloseTo(tax, 6);
    expect(banks.reduce((a, b) => a + bankWithheld(2027, b, LIMIT), 0)).toBeCloseTo(withheld, 6);
  });

  test('с 2028 банк удерживает по шкале, до 2027 не удерживает', () => {
    expect(bankWithheld(2028, 3_000_000, LIMIT)).toBeCloseTo(ndfl(2_840_000), 6);
    expect(bankWithheld(2026, 3_000_000, LIMIT)).toBe(0);
  });

  test('банки не удерживают больше итогового налога', () => {
    let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    for (let i = 0; i < 5000; i++) {
      const banks = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => rnd() ** 4 * 40_000_000);
      const other = rnd() < 0.3 ? 0 : rnd() ** 3 * 60_000_000;
      const year = rnd() < 0.5 ? 2027 : 2028;
      const tax = interestTax(banks.reduce((a, b) => a + b, 0), LIMIT, other);
      const withheld = banks.reduce((a, b) => a + bankWithheld(year, b, LIMIT), 0);
      expect(withheld).toBeLessThanOrEqual(tax + 0.01);
    }
  });
});

describe('прочий доход', () => {
  const params: CalcParams = { taxRate: 13, taxFreeLimit: 160_000, keyRate: 14 };
  test('не отвечал: по ставке, которую поставил для 2026 года', () => {
    expect(otherIncomeOf(params)).toBe(0);
    expect(otherIncomeOf({ ...params, taxRate: 15 })).toBe(2_400_000);
  });
  test('ответ важнее старой ставки', () => {
    expect(otherIncomeOf({ ...params, taxRate: 15, incomeOver24: false })).toBe(0);
    expect(otherIncomeOf({ ...params, incomeOver24: true })).toBe(2_400_000);
  });
  test('зарплата: в месяц на руки и за год до налога', () => {
    const over = { ...params, incomeOver24: true };
    expect(otherIncomeOf({ ...over, otherIncome: { amount: 150_000, basis: 'monthNet' } })).toBeCloseTo(2_068_965.52, 2);
    expect(otherIncomeOf({ ...over, otherIncome: { amount: 3_000_000, basis: 'yearGross' } })).toBe(3_000_000);
  });
});

test('облигации и ЦФА — у площадки с 2027 года, по флагу — всегда', () => {
  const asset = { id: 'a' } as Asset;
  const bond = { typeId: 'bond' } as FinancialInstrument;
  const deposit = { typeId: 'deposit' } as FinancialInstrument;
  expect(isPlatformTaxed(asset, bond, 2026)).toBe(false);
  expect(isPlatformTaxed(asset, bond, 2027)).toBe(true);
  expect(isPlatformTaxed(asset, deposit, 2027)).toBe(false);
  expect(isPlatformTaxed({ ...asset, taxWithheldByBank: true }, deposit, 2026)).toBe(true);
});
