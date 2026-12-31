import { grossFromNet, ndfl } from '@/calc/ndfl';
import type { AppData } from '@/storage/types';
import type { CalcParams, FreeCapitalEntry } from './types';
import { localDay, validDay, type IisMovement } from './iis';
import { uid } from '@/utils/id';

export function settingsIncome(params: CalcParams, year: number) {
  const income = params.otherIncome;
  if (income?.year !== year || !(params.incomeOver24 ?? params.taxRate > 13) ||
      !Number.isFinite(income.amount) || income.amount <= 0) return undefined;
  return income.basis === 'monthNet' ? grossFromNet(income.amount * 12) : income.amount;
}

export function estimateRefund(year: number, annual: number, income?: number, used = 0) {
  const base = Math.min(annual, Math.max(0, 400_000 - used));
  const tax = (x: number) => year === 2024
    ? Math.min(x, 5_000_000) * 0.13 + Math.max(0, x - 5_000_000) * 0.15
    : ndfl(x);
  const estimate = income === undefined ? base * 0.13 : tax(income) - tax(Math.max(0, income - base));
  return { base, estimate: Math.round(estimate) };
}

export function validReceipts(entries: FreeCapitalEntry[]) {
  const years = new Set<number>();
  for (const entry of entries) {
    const year = entry.iisRefundYear;
    if (year === undefined) continue;
    if (!Number.isInteger(year) || year < 2024 || years.has(year) ||
        !validDay(entry.date) || entry.date < year + '-01-01' ||
        entry.currency !== 'RUB' || !Number.isFinite(entry.amount) || entry.amount <= 0 ||
        entry.amount > Number.MAX_SAFE_INTEGER / 100 || !entry.id ||
        typeof entry.createdAt !== 'string' || (entry.comment !== undefined && typeof entry.comment !== 'string') ||
        entries.filter(e => e.id === entry.id).length !== 1) return false;
    years.add(year);
  }
  return true;
}

// Единственный источник факта — сама операция кошелька. Старое окно не может
// повторно зачислить деньги или заменить уже исправленную запись.
export function setReceipt(data: AppData, year: number, previous?: FreeCapitalEntry, payment?: IisMovement): AppData {
  const entries = data.freeCapitalEntries;
  const current = entries.find(e => e.iisRefundYear === year);
  if (current !== previous) return data;
  if (!payment) return current ? { ...data, freeCapitalEntries: entries.filter(e => e !== current) } : data;
  if (payment.date > localDay()) throw new Error('Дата получения в будущем');
  const updated: FreeCapitalEntry = {
    ...(current ?? { id: uid('iis-'), createdAt: new Date().toISOString(),
      currency: 'RUB', comment: 'Возврат НДФЛ по ИИС-3 за ' + year, iisRefundYear: year }),
    date: payment.date, amount: payment.amount,
  };
  const next = current ? entries.map(e => e === current ? updated : e) : [...entries, updated];
  if (!validReceipts(next)) throw new Error('Проверьте сумму и дату возврата');
  return { ...data, freeCapitalEntries: next };
}
