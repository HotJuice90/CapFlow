import { lastMeeting, meetingOutcome, nextMeeting, shouldSyncKeyRate, upcomingMeetings, latestDisplayedMeeting } from './keyRateMeetings';

const meetings = ['2026-07-24', '2026-09-11', '2026-10-23'];

describe('график заседаний', () => {
  it('переходит с последнего заседания 2026 года на календарь 2027 года', () => {
    expect(nextMeeting(new Date(2026, 11, 31))).toBe('2027-02-12');
    expect(lastMeeting(new Date(2027, 11, 31))).toBe('2027-12-17');
  });
  it('последнее состоявшееся — не путать с ближайшим будущим', () => {
    expect(lastMeeting(new Date(2026, 8, 26), meetings)).toBe('2026-09-11');
    expect(nextMeeting(new Date(2026, 8, 26), meetings)).toBe('2026-10-23');
  });

  it('заседание сегодня считается состоявшимся', () => {
    expect(lastMeeting(new Date(2026, 8, 11), meetings)).toBe('2026-09-11');
  });

  it('график кончился — следующего нет, но последнее остаётся', () => {
    expect(nextMeeting(new Date(2027, 0, 15), meetings)).toBeUndefined();
    expect(lastMeeting(new Date(2027, 0, 15), meetings)).toBe('2026-10-23');
  });

  it('ставку сохранили: изменений после заседания нет', () => {
    expect(meetingOutcome('2026-09-11', ['2026-07-27', '2026-06-22'])).toBe('kept');
  });

  it('ставку изменили: решение вступило в силу через несколько дней после заседания', () => {
    expect(meetingOutcome('2026-07-24', ['2026-07-27', '2026-06-22'])).toBe('changed');
  });
});

describe('shouldSyncKeyRate', () => {
  it('ни разу не сверялись — сверяемся', () => {
    expect(shouldSyncKeyRate(null, new Date(2026, 8, 26), meetings)).toBe(true);
  });

  it('после прошлой сверки прошло заседание — сверяемся', () => {
    expect(shouldSyncKeyRate('2026-09-01T10:00:00.000Z', new Date(2026, 8, 26), meetings)).toBe(true);
  });

  it('заседаний с прошлой сверки не было — не дёргаем ЦБ', () => {
    expect(shouldSyncKeyRate('2026-09-20T10:00:00.000Z', new Date(2026, 8, 26), meetings)).toBe(false);
  });

  it('график кончился, но сверка давно — всё равно сверяемся', () => {
    expect(shouldSyncKeyRate('2026-11-01T10:00:00.000Z', new Date(2027, 5, 1), meetings)).toBe(true);
  });
});

describe('календарь на экране ставки', () => {
  const now = new Date('2026-12-31T21:05:00Z');
  it('показывает все будущие заседания следующего года из резерва', () => {
    const dates = upcomingMeetings(now);
    expect(dates).toHaveLength(8);
    expect(dates[0]).toBe('2027-02-12');
  });
  it('показывает перенос, а не дублирует старую дату', () => {
    const dates = upcomingMeetings(now);
    const updated = ['2027-02-15', ...dates.slice(1)];
    expect(upcomingMeetings(now, updated)).toEqual(updated);
  });
  it('показывает заседание сегодняшнего дня до времени решения', () => {
    expect(upcomingMeetings(new Date('2027-02-12T10:29:00Z'))[0]).toBe('2027-02-12');
    expect(upcomingMeetings(new Date('2027-02-12T10:30:00Z'))[0]).toBe('2027-03-19');
  });
});

test('показываем только последнее заседание, не заменяя дату изменения ставки', () => {
  expect(latestDisplayedMeeting(new Date('2026-12-31T12:00:00Z'))).toBe('2026-12-18');
  expect(latestDisplayedMeeting(new Date('2026-12-18T10:29:00Z'))).toBe('2026-10-23');
  expect(latestDisplayedMeeting(new Date('2026-12-18T10:30:00Z'))).toBe('2026-12-18');
});
