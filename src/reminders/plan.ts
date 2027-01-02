import { addDays, parseLocal } from '@/calc/dayCount';
import { upcomingMeetings } from '@/domain/keyRateMeetings';
import type { AppData } from '@/storage/types';
import { taxYear } from '@/state/taxYear';

export const defaults = { enabled: false, maturity: true, rate: true, tax: true, cbr: false, days: 3 };
export type Preferences = typeof defaults;
export const prefix = 'capflow.v1.';
export type Reminder = {
  identifier: string; at: number; title: string; body: string;
  data: { kind: 'maturity' | 'rate' | 'tax' | 'cbr'; target: string };
};

export function readPreferences(raw: string | null): Preferences {
  const p = raw && JSON.parse(raw);
  return p && [1, 3, 7].includes(p.days) &&
    ['enabled', 'maturity', 'rate', 'tax', 'cbr'].every(k => typeof p[k] === 'boolean') ? p : defaults;
}

export function plan(data: AppData, p: Preferences, granted: boolean, now: Date): Reminder[] {
  if (!p.enabled || !granted) return [];
  const result = new Map<string, Reminder>();
  function add(kind: Reminder['data']['kind'], target: string, day: string, title: string, body: string) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || addDays(day, 0) !== day) return;
    const date = parseLocal(addDays(day, -p.days));
    const at = date.setHours(9, 0, 0, 0);
    if (at <= now.getTime()) return;
    const identifier = prefix + kind + '.' + target + '.' + day + '.' + at;
    result.set(identifier, { identifier, at, title, body: day.slice(8) + '.' + day.slice(5, 7) + ' · ' + body, data: { kind, target } });
  }
  if (p.maturity || p.rate) {
    const instruments = new Map(data.instruments.map(i => [i.id, i]));
    for (const asset of data.assets) {
      const i = instruments.get(asset.instrumentId);
      if (!i || asset.status !== 'active' || asset.closedDate) continue;
      const end = i.behavior === 'term' ? asset.endDate : undefined;
      if (p.maturity && end && end >= asset.openDate) {
        add('maturity', asset.id, end, 'Заканчивается срок актива', 'Проверьте условия закрытия или продления.');
      }
      if (p.rate) for (const change of asset.rateAdjustments ?? []) {
        if (change.date > asset.openDate && (!end || change.date < end))
          add('rate', asset.id, change.date, 'Изменится ставка', 'Запланирована смена ставки по активу.');
      }
    }
  }
  if (p.cbr) for (const day of upcomingMeetings(now, data.meetingCalendar?.dates))
    add('cbr', '', day, 'Заседание Банка России', 'Решение по ключевой ставке ожидается в 13:30 мск.');
  if (p.tax) for (const year of [now.getFullYear() - 1, now.getFullYear()]) {
    const annual = taxYear(data, year, now);
    if (annual.full.toPay >= 0.5)
      add('tax', String(year), annual.dueDate, 'Срок уплаты НДФЛ', 'По оценке возможна доплата за ' + year + ' год. Проверьте уведомление ФНС.');
  }
  return [...result.values()].sort((a, b) => a.at - b.at).slice(0, 60);
}

export function changes(existing: string[], wanted: Reminder[]) {
  const before = new Set(existing.filter(id => id.startsWith(prefix)));
  const after = new Set(wanted.map(r => r.identifier));
  return { remove: [...before].filter(id => !after.has(id)), add: wanted.filter(r => !before.has(r.identifier)) };
}
