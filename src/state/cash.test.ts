import { emptyAppData, type AppData } from '@/storage/types';
import { parseBackup, serializeBackup } from '@/backup/format';
import { recordPayment, changeStatus, saveAccount, type Payment } from './cash';
import { payoutTax } from './taxYear';

const date = '2025-02-01';
const initial = (): AppData => ({
  ...emptyAppData(),
  instruments: [{ id: 'i', organizationId: 'o', name: 'Банк', typeId: 'savings', behavior: 'perpetual',
    capitalization: 'none', payoutPeriod: 'monthly' }],
  assets: [{ id: 'a', instrumentId: 'i', amount: 10000, currency: 'RUB', rate: 10, openDate: '2025-01-01', payoutsSince: '2025-01-01', status: 'active' }],
});
const payment: Payment = { assetId: 'a', action: 'wallet', date, currency: 'RUB', amount: 100, withheld: 13, comment: 'Тест' };
const restore = (d: AppData) => parseBackup(serializeBackup(d, {})).data;

it('повтор, исправление и отмена связанной выплаты после импорта', () => {
  const paid = restore(recordPayment(initial(), payment));
  expect(paid.freeCapitalEntries[0].amount).toBe(87);
  expect(recordPayment(paid, payment)).toBe(paid);
  const old = paid.assets[0].payouts![0];
  expect(old.amount).toBe(100);
  const edit = { ...payment, previousId: old.id, withheld: 5 };
  const next = recordPayment(paid, edit);
  expect(next.freeCapitalEntries).toHaveLength(1);
  expect(next.freeCapitalEntries[0].amount).toBe(95);
  expect(recordPayment(next, edit)).toBe(next);
  expect(recordPayment(next, { ...payment, previousId: next.assets[0].payouts![0].id, action: 'undo' }).freeCapitalEntries).toHaveLength(0);
  expect(() => restore({ ...next, freeCapitalEntries: [] })).toThrow();
});

it('закрытие и восстановление не дублируют и не удаляют прошлые выплаты', () => {
  const paid = recordPayment(initial(), payment);
  const closed = restore(changeStatus(paid, 'a', 'closed', date, 10000, true));
  expect(changeStatus(closed, 'a', 'closed', date, 10000, true)).toBe(closed);
  expect(closed.freeCapitalEntries).toHaveLength(2);
  expect(changeStatus(closed, 'a', 'active').freeCapitalEntries).toEqual(paid.freeCapitalEntries);
});

it('старая выплата без связи не зачисляется повторно', () => {
  const d = initial();
  d.assets[0].payouts = [{ id: 'old', date, action: 'wallet', amount: 100 }];
  const old = restore(d);
  expect(recordPayment(old, { ...payment, previousId: 'old' })).toBe(old);
});

it('взнос из кошелька учитывается один раз и проверяет остаток', () => {
  const paid = recordPayment(initial(), payment);
  const account = { name: 'ИИС', opened: date, valuations: [{ date, amount: 80 }],
    movements: [{ date, amount: 80, walletId: 'iis-in-test' }] };
  const next = restore(saveAccount(paid, account));
  expect(saveAccount(next, account).freeCapitalEntries).toHaveLength(2);
  expect(next.freeCapitalEntries[1].amount).toBe(-80);
  expect(saveAccount(next, { ...account, movements: [] }).freeCapitalEntries).toEqual(paid.freeCapitalEntries);
  expect(() => saveAccount(initial(), account)).toThrow();
});

it('льготная ставка не создаёт удержания', () => {
  const d = initial();
  d.assets[0].rate = 1;
  expect(payoutTax(d, d.assets[0], d.instruments[0], '2027-01-01', 500000)).toBe(0);
});
