import { fetchMeetings, mergeMeetings, moscowDay, parseMeetings, validCalendar } from './meetingCalendar';
import { KEY_RATE_MEETINGS, nextMeeting, shouldSyncKeyRate } from '@/domain/keyRateMeetings';
import { syncMeetings } from '@/state/actions/syncMeetings';
import { emptyAppData } from '@/storage/types';
import { migrate } from '@/storage/migrate';
import { parseBackup, serializeBackup } from '@/backup/format';

const now = new Date('2026-12-31T19:00:00Z');
const dates = ['12 февраля', '19 марта', '30 апреля', '11 июня', '30 июля', '10 сентября', '22 октября', '17 декабря'];
const expected = KEY_RATE_MEETINGS.filter(d => d.startsWith('2027-'));

// Фрагменты www.cbr.ru/dkp/cal_mp/ с отдельными блоками дня и события.
function fixture(year: number, rows = dates) {
  return rows.map(date => `<div class="main-events_day">
<div class="date col-md-5">${date.replace(' ', '&nbsp;')} ${year} года</div>
<div class="main-events offset-md-1 col-md-17">
<div class="main-event">
<div class="title"><span class="col-md-15">Заседание Совета директоров Банка России по&nbsp;ключевой ставке</span></div>
<div class="info col-md-15">Пресс-релиз по&nbsp;ключевой ставке <br />Среднесрочный прогноз</div>
</div></div></div>`).join('');
}

test('только заседания, переход года и московская полночь', () => {
  const other = fixture(2027, ['25 февраля']).replace('Заседание Совета директоров Банка России по&nbsp;ключевой ставке',
    'Резюме обсуждения ключевой ставки');
  const press = other.replace('Резюме обсуждения ключевой ставки', 'Пресс-конференция Председателя Банка России');
  const html = fixture(2028) + other + fixture(2027) + press + fixture(2024);
  expect(parseMeetings(html, now)).toEqual(expected);
  const january = new Date('2026-12-31T21:00:00Z');
  expect(moscowDay(january)).toBe('2027-01-01');
  const full = parseMeetings(html, january);
  expect(full).toHaveLength(16);
  expect(nextMeeting(new Date('2027-12-31T21:15:00Z'), full)).toBe('2028-02-12');
});

test('перенос заменяет старую дату, неполный год не портит другой', () => {
  const incoming = parseMeetings(fixture(2027).replace('12&nbsp;', '15&#160;') + fixture(2026, dates.slice(1)), now);
  const merged = mergeMeetings(KEY_RATE_MEETINGS, incoming);
  expect(merged).toHaveLength(KEY_RATE_MEETINGS.length);
  expect(merged).not.toContain('2027-02-12');
  expect(nextMeeting(now, merged)).toBe('2027-02-15');
  expect(merged).toContain('2026-02-13');
  expect(mergeMeetings(merged, expected.slice(1))).toEqual(merged);
});

test.each(['', '<html>ошибка</html>', fixture(2027, dates.slice(1)), fixture(2027).replace('12&nbsp;', '31&nbsp;'),
  fixture(2027, [...dates.slice(1), dates[1]])])('отклоняет ошибочный ответ %#', html => {
  expect(() => parseMeetings(html, now)).toThrow();
});

test('сверка после публикации и повторно в понедельник по Москве', () => {
  const morning = '2027-02-12T05:00:00Z';
  expect(shouldSyncKeyRate(morning, new Date('2027-02-12T10:29:00Z'), expected)).toBe(false);
  const afternoon = '2027-02-12T10:31:00Z';
  expect(shouldSyncKeyRate(morning, new Date(afternoon), expected)).toBe(true);
  expect(shouldSyncKeyRate(afternoon, new Date('2027-02-14T20:59:00Z'), expected)).toBe(false);
  expect(shouldSyncKeyRate(afternoon, new Date('2027-02-14T21:01:00Z'), expected)).toBe(true);
});

test('кеш сохраняется, офлайн действует последнее расписание или встроенный резерв', async () => {
  jest.useFakeTimers().setSystemTime(now);
  const original = global.fetch;
  const request = jest.fn();
  global.fetch = request;
  try {
    let data = emptyAppData();
    const persist: Parameters<typeof syncMeetings>[0] = async update => { data = update(data); };
    request.mockResolvedValueOnce({ ok: false, status: 503 });
    expect(await syncMeetings(persist)).toEqual(KEY_RATE_MEETINGS);
    expect(data.meetingCalendar).toBeUndefined();
    request.mockResolvedValueOnce({ ok: true, text: async () => fixture(2027).replace('12&nbsp;', '15&nbsp;') });
    await Promise.all([syncMeetings(persist), fetchMeetings()]);
    expect(request).toHaveBeenCalledTimes(2);
    const saved = data.meetingCalendar!;
    expect(validCalendar(saved)).toBe(true);
    expect(parseBackup(serializeBackup(data, {})).data.meetingCalendar).toEqual(saved);
    expect(migrate({ ...data, meetingCalendar: { ...saved, dates: ['bad'] } }).meetingCalendar).toBeUndefined();
    expect(nextMeeting(now, await syncMeetings(persist, saved))).toBe('2027-02-15');
    expect(request).toHaveBeenCalledTimes(2);
    request.mockRejectedValueOnce(new Error('offline'));
    const nextDay = new Date('2026-12-31T21:00:00Z');
    expect(nextMeeting(nextDay, await syncMeetings(persist, saved, nextDay))).toBe('2027-02-15');
    request.mockResolvedValueOnce({ ok: true, text: async () => '' });
    await syncMeetings(persist, saved, nextDay);
    expect(data.meetingCalendar).toBe(saved);
    expect(request).toHaveBeenCalledTimes(4);
  } finally {
    global.fetch = original;
    jest.useRealTimers();
  }
});
