import { addDays } from '@/calc/dayCount';
import { exemptDeposit, isPlatformTaxed } from '@/calc/ndfl';
import type { AppData } from '@/storage/types';
import { buildHistoryItems } from './base';
import { taxCurve, taxYear } from './taxYear';

/** Точки taxCurve — на начало дня. Превышение относится к предыдущему дню. */
export function taxOverview(data: AppData, year: number, now = new Date(), asOf?: string) {
  const annual = taxYear(data, year, now);
  const { full, agent } = annual;
  const start = year + '-01-01';
  const end = (year + 1) + '-01-01';
  const today = addDays(now, 0);
  const edge = asOf && asOf >= start && asOf < end && asOf <= today
    ? addDays(asOf, 1) : today < start ? start : today > end ? end : today;
  const point = edge === end ? full : edge === today || edge === start ? annual.fact
    : taxCurve(data, year, [edge], now)[0];
  const ids = new Set<string>();
  if (agent) {
    for (const { asset, instrument, closedAt } of buildHistoryItems(data, now).items) {
      if (asset.openDate >= end || (closedAt && addDays(closedAt, 0) < start) ||
          (asset.endDate && asset.endDate < start) ||
          isPlatformTaxed(asset, instrument, year) || exemptDeposit(asset, instrument, year)) continue;
      ids.add(instrument.organizationId);
    }
  }
  const orgs = new Map(data.organizations.map(o => [o.id, o]));
  const banks = [...ids].flatMap(id => {
    const org = orgs.get(id);
    if (!org || org.type !== 'Банк') return [];
    const paid = point.byOrg.get(id)?.paid ?? 0;
    const projected = full.byOrg.get(id);
    return [{
      org, paid, remaining: Math.max(0, full.limit - paid),
      held: point.byOrg.get(id)?.withheld ?? 0,
      annualPaid: projected?.paid ?? 0, annualHeld: projected?.withheld ?? 0,
      crossing: undefined as string | undefined,
    }];
  });
  // Один проход графика для всех банков. Не строим его при отсутствии превышений.
  const pending = new Set(banks.filter(b => b.annualPaid - full.limit > 1e-7));
  if (pending.size) {
    const edges: string[] = [];
    for (let day = start; day < end;) {
      day = addDays(day, 1);
      edges.push(day);
    }
    for (const [i, sample] of taxCurve(data, year, edges, now).entries()) {
      for (const bank of pending) {
        if ((sample.byOrg.get(bank.org.id)?.paid ?? 0) - full.limit > 1e-7) {
          bank.crossing = addDays(edges[i], -1);
          pending.delete(bank);
        }
      }
      if (!pending.size) break;
    }
  }
  const rank = (day?: string) => !day ? 2 : day < edge ? 0 : 1;
  banks.sort((a, b) => rank(a.crossing) - rank(b.crossing) ||
    (a.crossing ?? '').localeCompare(b.crossing ?? '') ||
    a.remaining - b.remaining || a.org.name.localeCompare(b.org.name, 'ru'));
  return { annual, point, banks, edge, hasUnknownBank: ids.size > banks.length };
}
