import { KEY_RATE_MEETINGS } from '@/domain/keyRateMeetings';
import { fetchMeetings, mergeMeetings, moscowDay, type MeetingCalendar } from '@/rates/meetingCalendar';
import type { Persist } from './persist';

// При запуске сверяемся раз за московский день. Явное обновление обходит
// этот интервал. Ошибка календаря не должна прерывать загрузку самих курсов.
export async function syncMeetings(persist: Persist, cache?: MeetingCalendar, now = new Date()) {
  const fallback = mergeMeetings(KEY_RATE_MEETINGS, cache?.dates ?? []);
  if (cache && moscowDay(new Date(cache.checkedAt)) === moscowDay(now)) return fallback;
  try {
    const incoming = await fetchMeetings();
    await persist(prev => {
      const dates = mergeMeetings(prev.meetingCalendar?.dates ?? [], incoming);
      return { ...prev, meetingCalendar: { dates, checkedAt: now.toISOString() } };
    });
    return mergeMeetings(fallback, incoming);
  } catch {
    return fallback;
  }
}
