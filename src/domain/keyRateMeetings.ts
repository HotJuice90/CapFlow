import { moscowDay } from '@/rates/meetingCalendar';

/**
 * График заседаний Совета директоров Банка России по ключевой ставке
 * (cbr.ru/dkp/cal_mp/). Только даты: решение может и не менять ставку, и
 * тогда в истории ставки такого заседания не видно вовсе — а человеку важно,
 * что ЦБ собирался и ставку СОХРАНИЛ, а не что «данные с июля».
 *
 * На экране график НЕ показывается: список изменений ставки и так всё говорит,
 * дословно цитировать ЦБ ни к чему. Работа у него другая — подсказывать, КОГДА
 * вообще имеет смысл спрашивать ЦБ о ставке (см. shouldSyncKeyRate): меняется
 * она только по итогам заседания, между ними опрос сервера — трафик впустую.
 *
 * Встроенный резерв для первого запуска без сети. Полные годы с сайта ЦБ
 * заменяют соответствующие годы этого списка (см. syncMeetings).
 *
 * Расписание до конца 2027 года.
 */
export const KEY_RATE_MEETINGS: string[] = [
  '2026-02-13',
  '2026-03-20',
  '2026-04-24',
  '2026-06-19',
  '2026-07-24',
  '2026-09-11',
  '2026-10-23',
  '2026-12-18',
  '2027-02-12',
  '2027-03-19',
  '2027-04-30',
  '2027-06-11',
  '2027-07-30',
  '2027-09-10',
  '2027-10-22',
  '2027-12-17',
];

/** Последнее СОСТОЯВШЕЕСЯ заседание, или undefined — если график ещё не начался. */
export function lastMeeting(now: Date = new Date(), meetings = KEY_RATE_MEETINGS): string | undefined {
  const today = moscowDay(now);
  let best: string | undefined;
  for (const d of meetings) {
    if (d <= today && (!best || d > best)) best = d;
  }
  return best;
}

/** Ближайшее предстоящее заседание, или undefined — если график кончился. */
export function nextMeeting(now: Date = new Date(), meetings = KEY_RATE_MEETINGS): string | undefined {
  const today = moscowDay(now);
  let best: string | undefined;
  for (const d of meetings) {
    if (d > today && (!best || d < best)) best = d;
  }
  return best;
}

/** Запасной интервал сверки — на случай, если график заседаний устарел. */
const STALE_MS = 30 * 24 * 3600 * 1000;

/**
 * Пора ли сверяться с ЦБ. Сверяемся не «раз в N дней», а когда с прошлой
 * сверки прошло заседание: только на нём ставка и может измениться, всё
 * остальное время опрос сервера бессмыслен. Запасной интервал нужен ровно
 * для одного случая: график в коде кончился или устарел.
 */
export function shouldSyncKeyRate(
  lastCheckedIso: string | null,
  now: Date = new Date(),
  meetings = KEY_RATE_MEETINGS,
): boolean {
  if (!lastCheckedIso) return true;
  const checked = new Date(lastCheckedIso);
  if (!Number.isFinite(checked.getTime()) || checked > now || now.getTime() - checked.getTime() > STALE_MS) return true;
  const last = lastMeeting(now, meetings);
  if (!last) return false;
  // Утренняя сверка не закрывает день решения. Дневной ряд ЦБ обновляется
  // по дате вступления в силу, поэтому повторяем после выходных.
  const release = new Date(last + 'T13:30:00+03:00');
  const effective = new Date(last + 'T00:00:00Z');
  do {
    effective.setUTCDate(effective.getUTCDate() + 1);
  } while (effective.getUTCDay() === 0 || effective.getUTCDay() === 6);
  const day = effective.toISOString().slice(0, 10);
  return (release <= now && checked < release) || (moscowDay(now) >= day && moscowDay(checked) < day);
}

/**
 * Что сделало последнее заседание со ставкой. Решение вступает в силу не в день
 * заседания, а через несколько дней — поэтому «изменили» определяем по тому,
 * появилась ли в истории точка НЕ РАНЬШЕ даты заседания, а не по совпадению дат.
 */
export function meetingOutcome(
  meeting: string | undefined,
  changeDates: string[],
): 'kept' | 'changed' | 'unknown' {
  if (!meeting) return 'unknown';
  return changeDates.some((d) => d >= meeting) ? 'changed' : 'kept';
}
