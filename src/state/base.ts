import type { Asset, CurrencyCode, FinancialInstrument } from '@/domain/types';
import { parseLocal } from '@/calc';
import type { AppData } from '@/storage/types';

/**
 * Общая база селекторов: курсы и список активов с датами жизни. Отдельно от
 * selectors.ts, чтобы taxYear.ts мог этим пользоваться без кругового импорта.
 */

/** Действующий курс валюты: ручной override приоритетнее автокурса ЦБ. */
export function effectiveRate(data: AppData, code: CurrencyCode): number {
  return data.manualRates[code] ?? data.rates[code] ?? 1;
}

/** Курс code относительно base (сколько base за 1 единицу code) — кросс-курс через ₽. */
export function crossRate(data: AppData, code: CurrencyCode, base: CurrencyCode): number {
  return effectiveRate(data, code) / effectiveRate(data, base);
}

/** Пересчёт суммы из валюты актива в основную валюту приложения (по последним курсам). */
export function convert(amount: number, from: CurrencyCode, data: AppData): number {
  const inRub = amount * effectiveRate(data, from);
  return inRub / effectiveRate(data, data.settings.defaultCurrency);
}

export function closedDateFallback(data: AppData, assetId: string): string | undefined {
  const snaps = data.snapshots.filter((s) => s.assetId === assetId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return snaps[0]?.createdAt.slice(0, 10);
}

export interface HistoryItem {
  asset: Asset;
  instrument: FinancialInstrument;
  openDate: Date;
  /** Дата РЕАЛЬНОГО закрытия (последний снапшот), не плановый endDate — null, если ещё активен. */
  closedAt: Date | null;
}

/** Активы (любого статуса) + дата их реального открытия/закрытия — общая база
 *  для всех реконструкций «капитал/доход по дням из первичных данных». */
export function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export function buildHistoryItems(data: AppData, now: Date): { items: HistoryItem[]; earliestOpen: number } {
  const instrById = new Map(data.instruments.map((i) => [i.id, i]));
  const closedAtById = new Map<string, string>();
  for (const s of data.snapshots) {
    const prev = closedAtById.get(s.assetId);
    if (!prev || s.createdAt > prev) closedAtById.set(s.assetId, s.createdAt);
  }

  const items = data.assets
    .map((asset): HistoryItem | null => {
      const instrument = instrById.get(asset.instrumentId);
      if (!instrument) return null;
      const openDate = parseLocal(asset.openDate);
      // Приоритет — фактическая дата закрытия, указанная пользователем. Снапшот
      // (момент нажатия кнопки) остаётся фолбэком для старых записей, где поля
      // ещё не было. Нормализуем к началу дня: закрытие — событие дня, а не
      // «21:20», иначе актив доживал до конца своего последнего дня и на
      // границе пересекался с новым, куда переложили те же деньги.
      const closedRaw = asset.closedDate
        ? parseLocal(asset.closedDate)
        : new Date(closedAtById.get(asset.id) ?? now);
      const closedAt = asset.status !== 'active' ? startOfDay(closedRaw) : null;
      return { asset, instrument, openDate, closedAt };
    })
    .filter((x): x is HistoryItem => x !== null);

  const opens = items.map((it) => it.openDate.getTime());
  const earliestOpen = opens.length ? Math.min(...opens) : now.getTime();
  return { items, earliestOpen };
}
