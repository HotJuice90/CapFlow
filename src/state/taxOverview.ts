import { addDays } from '@/calc/dayCount';
import { exemptDeposit, FLAT_RATE, isPlatformTaxed } from '@/calc/ndfl';
import type { AppData } from '@/storage/types';
import { buildHistoryItems } from './base';
import { taxCurve, taxYear, type TaxYear } from './taxYear';
import { taxPosition } from './taxPosition';

interface Milestones {
  limit?: string;
  banks: Map<string, string>;
  steps: Map<number, string>;
}

// taxYear уже привязан к версии портфеля, году и дню. При выборе даты
// переиспользуем только даты событий, не сохраняем сотни снимков портфеля.
const cache = new WeakMap<TaxYear, Milestones>();

function milestones(data: AppData, annual: TaxYear, now: Date): Milestones {
  const hit = cache.get(annual);
  if (hit) return hit;
  const result: Milestones = { banks: new Map(), steps: new Map() };
  const { year, full } = annual;
  const end = (year + 1) + '-01-01';
  const start = year + '-01-01';
  const last = taxPosition(data, annual, full, end, now);
  const forecastSteps = last?.baseRub !== undefined && last.rate > FLAT_RATE;
  if ((full.limit > 0 && full.paid + 1e-7 >= full.limit) || forecastSteps) {
    const edges: string[] = [];
    for (let day = start; day < end;) {
      day = addDays(day, 1);
      edges.push(day);
    }
    for (const [i, sample] of taxCurve(data, year, edges, now).entries()) {
      const day = i === 0 ? start : edges[i - 1];
      if (!result.limit && full.limit > 0 && sample.paid + 1e-7 >= full.limit) result.limit = day;
      for (const [id, bank] of sample.byOrg) {
        if (bank.paid - full.limit > 1e-7 && !result.banks.has(id)) result.banks.set(id, day);
      }
      if (forecastSteps) {
        const step = taxPosition(data, annual, sample, edges[i], now);
        if (step && !result.steps.has(step.rate)) result.steps.set(step.rate, day);
      }
    }
  }
  cache.set(annual, result);
  return result;
}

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
  const position = taxPosition(data, annual, point, edge, now);
  const timeline = milestones(data, annual, now);
  const nextStep = position?.nextRate;
  // Одна крупная выплата может пересечь несколько ступеней сразу.
  const transition = nextStep === undefined ? undefined : [...timeline.steps]
    .find(([rate, date]) => rate >= nextStep && date >= edge)?.[1];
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
      crossing: timeline.banks.get(id),
    }];
  });
  const rank = (day?: string) => !day ? 2 : day < edge ? 0 : 1;
  banks.sort((a, b) => rank(a.crossing) - rank(b.crossing) ||
    (a.crossing ?? '').localeCompare(b.crossing ?? '') ||
    a.remaining - b.remaining || a.org.name.localeCompare(b.org.name, 'ru'));
  return { annual, point, banks, edge, position, transition, limitDate: timeline.limit, hasUnknownBank: ids.size > banks.length };
}
