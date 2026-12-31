const MONTHS = 'января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');
const URL = 'https://www.cbr.ru/dkp/cal_mp/';

export interface MeetingCalendar {
  dates: string[];
  checkedAt: string;
}

export function moscowDay(now: Date): string {
  return new Date(now.getTime() + 3 * 3600_000).toISOString().slice(0, 10);
}

// Принимаем год целиком. Обрезанный ответ не должен отменить заседание.
// Внеплановые заседания возможны, поэтому восемь — нижняя граница.
function complete(dates: string[]): boolean {
  if (dates.length < 8 || dates.length > 16) return false;
  const quarters = new Set<number>();
  for (const date of dates) {
    if (typeof date !== 'string' || !/^20\d\d-\d\d-\d\d$/.test(date) ||
        !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) return false;
    quarters.add(Math.ceil(Number(date.slice(5, 7)) / 3));
  }
  return quarters.size === 4 && new Set(dates).size === dates.length;
}

function years(dates: string[]) {
  const groups = new Map<string, string[]>();
  for (const date of dates) {
    const year = date.slice(0, 4);
    const group = groups.get(year) ?? [];
    group.push(date);
    groups.set(year, group);
  }
  return groups;
}

export function validCalendar(value: unknown): value is MeetingCalendar {
  const cache = value as MeetingCalendar;
  return !!cache && typeof cache.checkedAt === 'string' && Number.isFinite(Date.parse(cache.checkedAt)) &&
    Array.isArray(cache.dates) && cache.dates.length > 0 && cache.dates.every(d => typeof d === 'string') &&
    [...years(cache.dates).values()].every(complete);
}

// Замена по году, а не объединение дат: при переносе старая дата исчезает.
export function mergeMeetings(previous: string[], incoming: string[]): string[] {
  const result = years(previous);
  for (const [year, dates] of years(incoming)) {
    if (complete(dates) && dates.length >= (result.get(year)?.length ?? 0)) result.set(year, dates);
  }
  return [...result.values()].flat().sort();
}

export function parseMeetings(html: string, now = new Date()): string[] {
  const year = Number(moscowDay(now).slice(0, 4));
  const dates: string[] = [];
  const days = html.replace(/&(?:nbsp|#160|#xa0);/gi, ' ').replace(/\s+/g, ' ')
    .split(/<div\b[^>]*\bclass=["']main-events_day["'][^>]*>/i);
  for (const block of days.slice(1)) {
    const date = /<div\b[^>]*\bclass=["']date(?: [^"']*)?["'][^>]*>\s*(\d{1,2}) ([а-я]+) (\d{4}) года\s*<\/div>/i.exec(block);
    if (!date || Number(date[3]) < year - 1 || Number(date[3]) > year + 1) continue;
    if (!/<div\b[^>]*\bclass=["']title["'][^>]*>\s*(?:<span[^>]*>)?\s*Заседание Совета директоров Банка России по ключевой ставке\s*<\//i.test(block)) continue;
    const month = MONTHS.indexOf(date[2].toLowerCase()) + 1;
    dates.push([date[3], String(month).padStart(2, '0'), date[1].padStart(2, '0')].join('-'));
  }
  const result = mergeMeetings([], dates);
  if (!result.some(d => Number(d.slice(0, 4)) >= year)) throw new Error('Нет полного календаря ЦБ');
  return result;
}

let pending: Promise<string[]> | undefined;

export function fetchMeetings(): Promise<string[]> {
  if (pending) return pending;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  pending = fetch(URL, { signal: controller.signal })
    .then(async response => {
      if (!response.ok) throw new Error('Ошибка календаря ЦБ ' + response.status);
      return parseMeetings(await response.text());
    })
    .finally(() => {
      clearTimeout(timeout);
      pending = undefined;
    });
  return pending;
}
