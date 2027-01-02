import { emptyAppData } from '@/storage/types';
import { changes, defaults, plan, readPreferences } from './plan';
import { upcomingMeetings } from '@/domain/keyRateMeetings';

const now = new Date(2027, 0, 2, 8);
const prefs = { ...defaults, enabled: true, tax: false };
function portfolio() {
  const d = emptyAppData();
  d.instruments = [{ id: 'a', organizationId: 'bank', name: 'Вклад', typeId: 'deposit', behavior: 'term', payoutPeriod: 'end' }];
  d.assets = [{ id: '1', instrumentId: 'a', status: 'active', currency: 'RUB', amount: 123456, rate: 13,
    openDate: '2026-12-01', endDate: '2027-01-05' }];
  return d;
}
test('разрешение и настройка обязательны, нет запроса при чтении старых данных', () => {
  expect(readPreferences(null).enabled).toBe(false);
  expect(readPreferences('{"enabled":true}')).toEqual(defaults);
  expect(readPreferences(JSON.stringify(prefs))).toEqual(prefs);
  expect(plan(portfolio(), defaults, true, now)).toEqual([]);
  expect(plan(portfolio(), prefs, false, now)).toEqual([]);
});
test('местные 09:00, переход года, пропуск прошедшего времени, без сумм', () => {
  const d = portfolio();
  const [r] = plan(d, prefs, true, now);
  expect(r.at).toBe(+new Date(2027, 0, 2, 9));
  expect(JSON.stringify(r)).not.toContain('123456');
  expect(plan(d, prefs, true, new Date(r.at))).toEqual([]);
  expect(plan(d, { ...prefs, days: 7 }, true, new Date(2026, 11, 20))[0].at).toBe(+new Date(2026, 11, 29, 9));
});
test('повторный запуск, импорт, правка срока, отключение и чужие уведомления', () => {
  const d = portfolio();
  const [r] = plan(d, prefs, true, now);
  const existing = [r.identifier, 'unrelated'];
  expect(changes(existing, plan(JSON.parse(JSON.stringify(d)), prefs, true, now))).toEqual({ add: [], remove: [] });
  d.assets[0].endDate = '2027-01-06';
  const newer = plan(d, prefs, true, now);
  expect(changes(existing, newer)).toEqual({ add: newer, remove: [r.identifier] });
  expect(changes(existing, [])).toEqual({ add: [], remove: [r.identifier] });
  d.assets[0].status = 'archived';
  expect(plan(d, prefs, true, now)).toEqual([]);
  d.assets = [];
  expect(plan(d, prefs, true, now)).toEqual([]);
});
test('по накопительному счёту только явная смена ставки, одна на дату', () => {
  const d = portfolio();
  d.instruments[0].behavior = 'perpetual';
  expect(plan(d, prefs, true, now)).toEqual([]);
  const change = { id: 'r', date: '2027-03-01', rate: 10 };
  d.assets[0].rateAdjustments = [change, { ...change, id: 'b' }];
  expect(plan(d, prefs, true, now).map(r => r.data.kind)).toEqual(['rate']);
  expect(plan(d, { ...prefs, rate: false }, true, now)).toEqual([]);
});
test('перенос заседания заменяет только одну дату', () => {
  const d = emptyAppData();
  const cb = { ...prefs, cbr: true };
  const old = plan(d, cb, true, now);
  expect(old[0].at).toBe(+new Date(2027, 1, 9, 9));
  const dates = upcomingMeetings(now).map(day => day === '2027-02-12' ? '2027-02-15' : day);
  d.meetingCalendar = { dates, checkedAt: now.toISOString() };
  const diff = changes(old.map(r => r.identifier), plan(d, cb, true, now));
  expect(diff.remove).toEqual([old[0].identifier]);
  expect(diff.add.map(r => r.at)).toEqual([+new Date(2027, 1, 12, 9)]);
});
test('срок уплаты только для положительной оценки за соответствующий год', () => {
  const d = portfolio();
  const tax = { ...prefs, maturity: false, tax: true };
  expect(plan(portfolio(), tax, true, now)).toEqual([]);
  Object.assign(d.assets[0], { openDate: '2026-01-01', endDate: '2026-12-01', amount: 4000000, status: 'closed', closedDate: '2026-12-01' });
  const [r] = plan(d, tax, true, now);
  expect(r.at).toBe(+new Date(2027, 10, 28, 9));
  expect(r.body).toContain('оценке');
  expect(r.data.target).toBe('2026');
});
