/**
 * Учёт дней. День-каунт actual/365-366 (решение #2): делим на реальное число
 * дней в году. Всё считается относительно локального устройства (решение спеки).
 *
 * Парсим даты в локальном времени, чтобы ISO-строки 'YYYY-MM-DD' не «уезжали»
 * на сутки в часовых поясах западнее UTC.
 */

export function parseLocal(value: string | Date): Date {
  if (value instanceof Date) return value;
  const [y, m, d] = value.split('-').map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1);
}

/**
 * Индекс календарного дня (целое) — стабилен к часовым поясам.
 *
 * Для строк результат кэшируется: в расчётах одни и те же ISO-даты проходят
 * через diffDays десятки тысяч раз (границы капитализации, контрольные точки),
 * а каждый вызов иначе создаёт Date и уходит в Date.UTC. Кэш по строке —
 * чистая экономия без изменения смысла: дата в строку не меняется никогда.
 */
const dayIndexCache = new Map<string, number>();

export function dayIndex(value: string | Date): number {
  if (typeof value === 'string') {
    const hit = dayIndexCache.get(value);
    if (hit !== undefined) return hit;
    const computed = fromDate(parseLocal(value));
    // Размер кэша ограничиваем: строки дат приходят из данных пользователя,
    // и безлимитная карта на длинной сессии — медленная утечка.
    if (dayIndexCache.size > 20_000) dayIndexCache.clear();
    dayIndexCache.set(value, computed);
    return computed;
  }
  return fromDate(value);
}

function fromDate(d: Date): number {
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
}

/** Целое число дней между датами: b − a. */
export function diffDays(a: string | Date, b: string | Date): number {
  return dayIndex(b) - dayIndex(a);
}

export function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Число дней в году конкретной даты (365/366). */
export function daysInYear(value: string | Date): number {
  return isLeapYear(parseLocal(value).getFullYear()) ? 366 : 365;
}

/**
 * Доля года в `days` днях с дня `fromIdx`: каждый день делится на длину СВОЕГО
 * года (365 или 366). Отрезок через Новый год режется по 1 января.
 */
export function yearShare(fromIdx: number, days: number): number {
  let share = 0;
  let at = fromIdx;
  const to = fromIdx + days;
  while (at < to) {
    const year = new Date(at * 86_400_000).getUTCFullYear();
    const next = Math.min(to, Date.UTC(year + 1, 0, 1) / 86_400_000);
    share += (next - at) / (isLeapYear(year) ? 366 : 365);
    at = next;
  }
  return share;
}

/** Число дней в текущем календарном месяце даты (28..31) — как считают банки «прогноз на месяц». */
export function daysInMonth(value: string | Date): number {
  const d = parseLocal(value);
  return new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Дата + N дней, в ISO 'YYYY-MM-DD' (локально, без сдвига часовым поясом). */
export function addDays(value: string | Date, days: number): string {
  const d = parseLocal(value);
  const result = new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
  const y = result.getFullYear();
  const m = String(result.getMonth() + 1).padStart(2, '0');
  const day = String(result.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
