import type { Asset } from './types';

/**
 * Точка отсчёта выплат (Asset.payoutsSince) у НОВОГО актива — день открытия.
 *
 * Без неё migrate при следующем запуске принимал свежий актив за старый и ставил
 * сегодняшнюю дату: счёт, заведённый задним числом, терял проценты на проценты.
 */
export function withPayoutsSince(asset: Asset): Asset {
  return asset.payoutsSince ? asset : { ...asset, payoutsSince: asset.openDate };
}

/**
 * Точка отсчёта после правки актива в форме. Стояла на дне открытия — едет за
 * ним, иначе сдвиг даты открытия снова отключил бы часть выплат. Стояла на дате
 * обновления (старые активы) — остаётся: их прошлое не пересчитываем.
 */
export function payoutsSinceAfterEdit(before: Asset, openDate: string): string | undefined {
  return before.payoutsSince === before.openDate ? openDate : before.payoutsSince;
}
