import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import type { Asset, FinancialInstrument, Organization } from '@/domain/types';
import { emptyAppData, type AppData } from '@/storage/types';
import { useAssetActions, type AssetActions } from './useAssetActions';

const oldOrg: Organization = { id: 'o1', name: 'Старый банк', type: 'Банк', color: '#000' };
const oldInstr: FinancialInstrument = {
  id: 'i1', organizationId: 'o1', name: 'Счёт', typeId: 'savings', behavior: 'perpetual', payoutPeriod: 'monthly',
};
const newOrg: Organization = { ...oldOrg, id: 'o2', name: 'Новый банк' };
const newInstr: FinancialInstrument = { ...oldInstr, id: 'i2', organizationId: 'o2', name: 'Новый счёт' };

const lived: Asset = {
  id: 'a', instrumentId: 'i1', amount: 1_000_000, currency: 'RUB', rate: 15, openDate: '2026-01-10',
  status: 'closed', closedDate: '2026-11-01', payoutsSince: '2026-09-28',
  payouts: [{ id: 'p', date: '2026-10-10', action: 'wallet', amount: 12_000 }],
  balanceAdjustments: [{ id: 'b', date: '2026-05-01', amount: 1_200_000 }],
  rateAdjustments: [{ id: 'r', date: '2026-06-01', rate: 14 }],
};
const other: Asset = { ...lived, id: 'b', status: 'active', closedDate: undefined };

/** Экшены поверх данных в памяти; счётчик — сколько раз данные записали. */
function setup(assets: Asset[]) {
  const state = {
    data: { ...emptyAppData(), organizations: [oldOrg], instruments: [oldInstr], assets } as AppData,
    writes: 0,
  };
  const persist = async (update: (prev: AppData) => AppData) => {
    state.data = update(state.data);
    state.writes += 1;
  };
  let actions!: AssetActions;
  function Probe() {
    actions = useAssetActions(persist);
    return null;
  }
  act(() => { TestRenderer.create(React.createElement(Probe)); });
  return { state, actions };
}

describe('createAssetBundle', () => {
  test('правка с новой площадкой и продуктом меняет актив на месте, одной записью', async () => {
    const { state, actions } = setup([lived, other]);
    const edited = { ...lived, instrumentId: 'i2' };
    await actions.createAssetBundle({ organization: newOrg, instrument: newInstr, asset: edited });
    expect(state.data.assets).toEqual([edited, other]);
    expect(state.data.organizations.map((o) => o.id)).toEqual(['o1', 'o2']);
    expect(state.data.instruments.map((i) => i.id)).toEqual(['i1', 'i2']);
    expect(state.writes).toBe(1);
  });

  test('новый продукт у прежней площадки — тоже без второго актива', async () => {
    const { state, actions } = setup([lived, other]);
    await actions.createAssetBundle({ instrument: { ...newInstr, organizationId: 'o1' }, asset: { ...lived, instrumentId: 'i2' } });
    expect(state.data.assets.map((a) => a.id)).toEqual(['a', 'b']);
    expect(state.data.organizations).toEqual([oldOrg]);
  });

  test('новый актив по-прежнему добавляется и получает точку отсчёта выплат', async () => {
    const { state, actions } = setup([other]);
    const fresh: Asset = { ...lived, id: 'n', instrumentId: 'i2', status: 'active', payoutsSince: undefined };
    await actions.createAssetBundle({ organization: newOrg, instrument: newInstr, asset: fresh });
    expect(state.data.assets.map((a) => a.id)).toEqual(['b', 'n']);
    expect(state.data.assets[1].payoutsSince).toBe('2026-01-10');
  });
});
