import type { Asset, FinancialInstrument } from './types';
import { payoutsSinceAfterEdit, withPayoutsSince } from './payoutsSince';
import { accrualSeries } from '@/calc';
import { migrate } from '@/storage/migrate';
import { emptyAppData } from '@/storage/types';

const instrument: FinancialInstrument = {
  id: 's', organizationId: 'o', name: 'Счёт', typeId: 'savings', behavior: 'perpetual',
  capitalization: 'none', payoutPeriod: 'monthly',
};
const asset: Asset = {
  id: 'a', instrumentId: 's', amount: 1_000_000, currency: 'RUB', rate: 15,
  openDate: '2026-06-01', status: 'active',
};
const AT = '2026-12-22';
const accrued = (a: Asset) => accrualSeries(a, instrument, [AT])[0].accrued;
const reload = (a: Asset) => migrate({ ...emptyAppData(), instruments: [instrument], assets: [a] }).assets[0];

describe('payoutsSince у нового актива', () => {
  beforeAll(() => { jest.useFakeTimers({ now: new Date(2026, 11, 22, 12) }); });
  afterAll(() => { jest.useRealTimers(); });

  test('счёт задним числом даёт одну сумму до и после перезапуска', () => {
    const created = withPayoutsSince(asset);
    expect(accrued(reload(created))).toBeCloseTo(accrued(created), 6);
    expect(accrued(created)).toBeCloseTo(accrued(asset), 6);
    // Сам баг: без поля перезапуск отнимал проценты на проценты.
    expect(accrued(asset) - accrued(reload(asset))).toBeGreaterThan(2_000);
  });

  test('заданное поле не трогаем: у старых активов цифры прежние', () => {
    const old = { ...asset, payoutsSince: '2026-09-28' };
    expect(withPayoutsSince(old)).toBe(old);
    expect(reload(old)).toEqual(old);
  });

  test('правка даты открытия двигает поле только у нового актива', () => {
    expect(payoutsSinceAfterEdit(withPayoutsSince(asset), '2026-03-01')).toBe('2026-03-01');
    expect(payoutsSinceAfterEdit({ ...asset, payoutsSince: '2026-09-28' }, '2026-03-01')).toBe('2026-09-28');
    expect(payoutsSinceAfterEdit(asset, '2026-03-01')).toBeUndefined();
  });
});
