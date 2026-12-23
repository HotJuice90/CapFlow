import { useCallback, useMemo } from 'react';
import type { Asset, AssetStatus, CurrencyCode, FinancialInstrument, Organization, Snapshot } from '@/domain/types';
import { calculate, ENGINE_VERSION, keepMovements } from '@/calc';
import { withPayoutsSince } from '@/domain/payoutsSince';
import { uid } from '@/utils/id';
import type { Persist } from './persist';

export interface AssetActions {
  addAsset: (asset: Asset) => Promise<void>;
  /** Актив вместе с новыми организацией/инструментом одной записью. Актив с
   * таким id уже есть (правка с новой площадкой или продуктом) — меняется на
   * месте: добавление давало второй актив с тем же id. */
  createAssetBundle: (bundle: { organization?: Organization; instrument?: FinancialInstrument; asset: Asset }) => Promise<void>;
  updateAsset: (asset: Asset) => Promise<void>;
  deleteAsset: (id: string) => Promise<void>;
  /** `closedDate` (ISO 'YYYY-MM-DD') — фактический день закрытия, а не момент
   *  нажатия кнопки: именно он определяет, до какого дня актив жил на графике.
   *  `closedPayout` — сколько вернулось при закрытии (см. Asset.closedPayout). */
  setAssetStatus: (id: string, status: AssetStatus, closedDate?: string, closedPayout?: number) => Promise<void>;
  /**
   * Решение по выплате процентов. Запись у актива и (для «в кошелёк») приход в
   * свободный капитал пишутся ОДНИМ persist: это одно движение денег, и
   * половина его в данных — хуже, чем ничего.
   */
  recordPayout: (args: {
    assetId: string;
    date: string;
    action: 'keep' | 'wallet';
    amount: number;
    currency: CurrencyCode;
    comment: string;
  }) => Promise<void>;
}

/** Актив до правки → после, с сохранением движений в нетронутых операциях (см. keepMovements). */
function replaceAsset(before: Asset, after: Asset, was: FinancialInstrument[], now = was): Asset {
  const from = was.find((i) => i.id === before.instrumentId);
  const to = now.find((i) => i.id === after.instrumentId);
  return from && to ? keepMovements(before, after, from, to) : after;
}

export function useAssetActions(persist: Persist): AssetActions {
  const addAsset = useCallback(
    async (asset: Asset) => {
      await persist((prev) => ({ ...prev, assets: [...prev.assets, withPayoutsSince(asset)] }));
    },
    [persist],
  );

  const createAssetBundle = useCallback(
    async (bundle: { organization?: Organization; instrument?: FinancialInstrument; asset: Asset }) => {
      await persist((prev) => {
        const instruments = bundle.instrument ? [...prev.instruments, bundle.instrument] : prev.instruments;
        return {
          ...prev,
          organizations: bundle.organization ? [...prev.organizations, bundle.organization] : prev.organizations,
          instruments,
          assets: prev.assets.some((a) => a.id === bundle.asset.id)
            ? prev.assets.map((a) => (a.id === bundle.asset.id
              ? replaceAsset(a, bundle.asset, prev.instruments, instruments) : a))
            : [...prev.assets, withPayoutsSince(bundle.asset)],
        };
      });
    },
    [persist],
  );

  const updateAsset = useCallback(
    async (asset: Asset) => {
      await persist((prev) => ({
        ...prev,
        assets: prev.assets.map((a) => (a.id === asset.id ? replaceAsset(a, asset, prev.instruments) : a)),
      }));
    },
    [persist],
  );

  const deleteAsset = useCallback(
    async (id: string) => {
      await persist((prev) => ({ ...prev, assets: prev.assets.filter((a) => a.id !== id) }));
    },
    [persist],
  );

  const setAssetStatus = useCallback(
    async (id: string, status: AssetStatus, closedDate?: string, closedPayout?: number) => {
      await persist((prev) => {
        const asset = prev.assets.find((a) => a.id === id);
        let snapshots = prev.snapshots;
        // фиксируем Snapshot при закрытии/архивации активного актива (решение #8)
        if (asset && asset.status === 'active' && (status === 'closed' || status === 'archived')) {
          const instr = prev.instruments.find((i) => i.id === asset.instrumentId);
          if (instr) {
            const snap: Snapshot = {
              id: uid('snap-'),
              assetId: id,
              createdAt: new Date().toISOString(),
              reason: status,
              excludeFromAnalytics: status === 'archived',
              engineVersion: ENGINE_VERSION,
              derived: calculate(asset, instr, prev.params),
              assetSnapshot: { ...asset, status, closedDate },
            };
            snapshots = [...prev.snapshots, snap];
          }
        }
        return {
          ...prev,
          assets: prev.assets.map((a) =>
            a.id === id
              // Возврат в active (восстановление из архива) — дату закрытия убираем,
              // иначе актив останется «мёртвым» на графике после восстановления.
              ? {
                  ...a, status,
                  closedDate: status === 'active' ? undefined : closedDate ?? a.closedDate,
                  closedPayout: status === 'active' ? undefined : closedPayout ?? a.closedPayout,
                }
              : a,
          ),
          snapshots,
        };
      });
    },
    [persist],
  );

  const recordPayout = useCallback(
    async ({ assetId, date, action, amount, currency, comment }: {
      assetId: string; date: string; action: 'keep' | 'wallet';
      amount: number; currency: CurrencyCode; comment: string;
    }) => {
      await persist((prev) => {
        const assets = prev.assets.map((a) => {
          if (a.id !== assetId) return a;
          const rest = (a.payouts ?? []).filter((p) => p.date !== date);
          return replaceAsset(a, {
            ...a,
            payouts: [
              ...rest,
              // Сумму храним только у «в кошелёк»: это факт движения денег, он
              // должен совпасть с записью в свободном капитале.
              { id: uid('po-'), date, action, ...(action === 'wallet' ? { amount } : {}) },
            ],
          }, prev.instruments);
        });
        const freeCapitalEntries = action === 'wallet'
          ? [...prev.freeCapitalEntries, {
              id: uid('fc-'),
              date,
              amount,
              currency,
              comment,
              createdAt: new Date().toISOString(),
            }]
          : prev.freeCapitalEntries;
        return { ...prev, assets, freeCapitalEntries };
      });
    },
    [persist],
  );

  return useMemo(
    () => ({ addAsset, createAssetBundle, updateAsset, deleteAsset, setAssetStatus, recordPayout }),
    [addAsset, createAssetBundle, updateAsset, deleteAsset, setAssetStatus, recordPayout],
  );
}
