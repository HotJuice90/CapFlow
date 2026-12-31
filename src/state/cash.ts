import type { AppData } from '@/storage/types';
import type { AssetStatus, CurrencyCode, FreeCapitalEntry } from '@/domain/types';
import { uid } from '@/utils/id';
import { keepMovements, payoutBoundaryDates } from '@/calc/engine';
import { localDay, validIis, type IisAccount } from '@/domain/iis';

export interface Payment {
  assetId: string;
  date: string;
  action: 'keep' | 'wallet' | 'undo';
  amount: number;
  withheld: number;
  previousId?: string;
  currency: CurrencyCode;
  comment: string;
}

function entry(id: string, date: string, amount: number, currency: CurrencyCode, comment: string): FreeCapitalEntry {
  return { id, date, amount, currency, comment, createdAt: new Date().toISOString() };
}

export function linked(data: AppData, id: string) {
  return data.assets.some(a => a.closeWalletId === id || a.payouts?.some(p => p.walletId === id)) ||
    !!data.iis?.movements.some(m => m.walletId === id);
}

export function recordPayment(data: AppData, p: Payment): AppData {
  const a = data.assets.find(x => x.id === p.assetId);
  const i = data.instruments.find(x => x.id === a?.instrumentId);
  if (!a || !i || a.status !== 'active' || p.currency !== a.currency || p.date < a.openDate ||
      p.date > localDay() || !Number.isFinite(p.amount) || !Number.isFinite(p.withheld) ||
      p.amount < 0 || p.withheld < 0 || p.withheld > p.amount) return data;
  if (i.behavior !== 'perpetual' || (a.capitalization ?? i.capitalization) === 'capitalize' ||
      (a.payoutsSince && p.date < a.payoutsSince) || !payoutBoundaryDates(a, i, p.date).includes(p.date)) return data;
  const old = a.payouts?.find(x => x.date === p.date);
  if (old?.id !== p.previousId || (old?.action === 'wallet' && old.withheld === undefined) ||
      (p.action === 'undo' && !old)) return data;
  const payouts = (a.payouts ?? []).filter(x => x.date !== p.date);
  const cash = data.freeCapitalEntries.filter(x => !old?.walletId || x.id !== old.walletId);
  if (p.action !== 'undo') {
    const net = Math.round((p.amount - p.withheld) * 100) / 100;
    const walletId = p.action === 'wallet' && net > 0 ? old?.walletId ?? uid('pay-') : undefined;
    if (walletId) cash.push(entry(walletId, p.date, net, a.currency, p.comment));
    payouts.push({ id: uid('po-'), date: p.date, action: p.action, amount: p.amount, withheld: p.withheld, walletId });
  }
  const next = keepMovements(a, { ...a, payouts }, i, i);
  return { ...data, assets: data.assets.map(x => x === a ? next : x), freeCapitalEntries: cash };
}

export function changeStatus(data: AppData, id: string, status: AssetStatus, date?: string, amount?: number, wallet = false): AppData {
  const a = data.assets.find(x => x.id === id);
  if (!a || a.status === status || (status === 'closed' && a.status !== 'active')) return data;
  const restore = status === 'active';
  const cash = data.freeCapitalEntries.filter(e => !restore || !a.closeWalletId || e.id !== a.closeWalletId);
  let closeWalletId = restore ? undefined : a.closeWalletId;
  if (wallet && status === 'closed' && date && amount !== undefined && amount > 0 && Number.isFinite(amount)) {
    closeWalletId = uid('close-');
    const name = a.title || data.instruments.find(i => i.id === a.instrumentId)?.name || 'Актив';
    cash.push(entry(closeWalletId, date, amount, a.currency, 'Закрытие: ' + name));
  }
  const updated = { ...a, status, closeWalletId, closedDate: restore ? undefined : date ?? a.closedDate,
    closedPayout: restore ? undefined : amount ?? a.closedPayout };
  return { ...data, assets: data.assets.map(x => x === a ? updated : x), freeCapitalEntries: cash };
}

export function saveAccount(data: AppData, iis?: IisAccount): AppData {
  // Удаление счёта сохраняет исторические списания, отмена взноса снимает только его связь.
  if (!iis) return { ...data, iis };
  if (!validIis(iis) || [...iis.movements, ...iis.valuations].some(e => e.date > localDay())) throw new Error('Проверьте данные ИИС');
  const prior = new Set(data.iis?.movements.map(m => m.walletId).filter(Boolean));
  const cash = data.freeCapitalEntries.filter(e => !prior.has(e.id));
  let available = cash.reduce((sum, e) => sum + (e.currency === 'RUB' ? e.amount : 0), 0);
  const original = data.freeCapitalEntries.reduce((sum, e) => sum + (e.currency === 'RUB' ? e.amount : 0), 0);
  for (const m of iis.movements) {
    if (!m.walletId) continue;
    if (m.amount <= 0 || cash.some(e => e.id === m.walletId)) throw new Error('Проверьте перевод');
    available -= m.amount;
    const previous = data.freeCapitalEntries.find(e => e.id === m.walletId);
    cash.push(previous ? { ...previous, date: m.date, amount: -m.amount }
      : entry(m.walletId, m.date, -m.amount, 'RUB', 'Взнос на ИИС-3'));
  }
  if (available < Math.min(0, original) - 0.001) throw new Error('Недостаточно свободных рублей');
  return { ...data, iis, freeCapitalEntries: cash };
}

export function validateLinks(data: AppData) {
  const seen = new Set<string>();
  function check(id: string | undefined, amount: number | undefined, date: string | undefined, currency: CurrencyCode) {
    if (id === undefined) return;
    const rows = data.freeCapitalEntries.filter(e => e.id === id);
    if (!id || typeof id !== 'string' || seen.has(id) || rows.length !== 1 || rows[0].iisRefundYear !== undefined ||
        rows[0].currency !== currency || rows[0].date !== date || rows[0].amount !== amount) {
      throw new Error('Нарушена связь со свободными деньгами');
    }
    seen.add(id);
  }
  for (const a of data.assets) {
    if (a.closeWalletId !== undefined && (typeof a.closeWalletId !== 'string' || !a.closeWalletId.startsWith('close-'))) throw new Error('Некорректная связь закрытия');
    check(a.closeWalletId, a.closedPayout, a.closedDate, a.currency);
    for (const p of a.payouts ?? []) {
      if (p.withheld === undefined && p.walletId === undefined) continue;
      if (p.amount === undefined || p.withheld === undefined || !Number.isFinite(p.amount) ||
          !Number.isFinite(p.withheld) || p.withheld < 0 || p.withheld > p.amount) throw new Error('Повреждена выплата');
      const net = Math.round((p.amount - p.withheld) * 100) / 100;
      if ((p.action === 'wallet' && net > 0) !== !!p.walletId) throw new Error('Нет связанной выплаты');
      if (p.walletId !== undefined && (typeof p.walletId !== 'string' || !p.walletId.startsWith('pay-'))) throw new Error('Некорректная связь выплаты');
      check(p.walletId, net, p.date, a.currency);
    }
  }
  for (const m of data.iis?.movements ?? []) check(m.walletId, -m.amount, m.date, 'RUB');
}