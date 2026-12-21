import { emptyAppData, type AppData } from '@/storage/types';
import { migrate } from '@/storage/migrate';
import { buildDemoData } from '@/data/seed';
import { calculate } from '@/calc';
import { backupFileName, parseBackup, serializeBackup } from './format';

/** Портфель, где заполнено всё, что вообще умеет хранить приложение. */
function fullData(): AppData {
  const demo = buildDemoData();
  const real = <T extends { isDemo?: boolean }>(list: T[]) => list.map((x) => ({ ...x, isDemo: false }));
  const [first, ...rest] = real(demo.assets);
  const asset = {
    ...first,
    title: 'Подушка «на чёрный день» 🏦',
    closedDate: '2026-12-01', status: 'closed' as const,
    balanceAdjustments: [{ id: 'b1', date: '2026-11-01', amount: 123_456.78, kind: 'interest' as const, taxWithheld: 12.34, isCorrection: true, comment: 'x' }],
    rateAdjustments: [{ id: 'r1', date: '2026-10-01', rate: 14.55 }],
    payouts: [{ id: 'p1', date: '2026-11-30', action: 'wallet' as const, amount: 99.01 }],
    payoutsSince: '2026-09-28', rateCapAmount: 1_500_000, rateAboveCap: 7, taxWithheldByBank: true,
  };
  const instruments = real(demo.instruments);
  const base = emptyAppData();
  return migrate({
    ...base,
    organizations: [...real(demo.organizations), { id: 'org-own', name: 'Своя', type: 'Брокер', color: '#123456', customImageUri: 'file:///data/org-logos/logo-1.jpg' }],
    instruments,
    assets: [asset, ...rest],
    snapshots: [{
      id: 's1', assetId: asset.id, createdAt: '2026-12-01T10:00:00.000Z', reason: 'closed', excludeFromAnalytics: false, engineVersion: '1',
      derived: calculate(asset, instruments.find((i) => i.id === asset.instrumentId)!, base.params), assetSnapshot: asset,
    }],
    params: { ...base.params, taxRate: 15, taxFreeLimit: 150_000, taxFreeLimitManual: true, incomeOver24: true, otherIncome: { amount: 300_000, basis: 'monthNet' } },
    settings: { ...base.settings, defaultCurrency: 'USD', kopecks: 'always' as never, navBar: 'dark', navLabels: true, abbreviateMillions: false },
    manualRates: { USD: 81.5 },
    ratesUpdatedAt: '2026-12-20T09:00:00.000Z',
    ratesHistory: [{ date: '2026-12-20', rates: { USD: 80.1 } }],
    keyRateUpdatedAt: '2026-12-20T09:00:00.000Z',
    seededDemo: true,
    taxYearRecords: [{ id: 't25', year: 2025, createdAt: '2026-01-01T00:00:00.000Z', keyRateUsed: 21, taxFreeLimit: 210_000, taxableIncome: 5, taxDue: 1, taxWithheld: 0, taxToPaySelf: 1, frozen: { otherIncome: 1, rates: { USD: 80 } } }],
    goals: [{ id: 'g1', title: 'Отпуск', kind: 'incomeRate', incomeRatePeriod: 'month', targetAmount: 50_000, currency: 'RUB', startDate: '2026-01-01', createdAt: '2026-01-01T00:00:00.000Z', status: 'active', icon: 'beach' }],
    freeCapitalEntries: [{ id: 'f1', date: '2026-12-01', amount: -500.5, currency: 'RUB', createdAt: '2026-12-01T00:00:00.000Z' }],
  });
}

const without = (patch: Record<string, unknown>) => JSON.stringify({ ...fullData(), ...patch });

describe('резервная копия', () => {
  it('туда и обратно без потерь', () => {
    const data = fullData();
    const back = parseBackup(serializeBackup(data, { 'org-own': 'QUJD' }, new Date('2026-12-21T12:00:00.000Z')));
    expect(back.data).toEqual(data);
    expect(back.logoFiles).toEqual({ 'org-own': 'QUJD' });
    expect(back.exportedAt).toBe('2026-12-21T12:00:00.000Z');
  });

  it('служебные поля файла не попадают в данные', () => {
    const { data } = parseBackup(serializeBackup(fullData(), {}));
    expect(data).not.toHaveProperty('exportedAt');
    expect(data).not.toHaveProperty('logoFiles');
  });

  it('читает старую копию: доводит до текущей формы сразу, а не после перезапуска', () => {
    const { organizations, instruments, assets } = fullData();
    const old = {
      schemaVersion: 1, organizations, instruments,
      assets: assets.map(({ payoutsSince: _, ...a }) => a),
    };
    const { data, exportedAt } = parseBackup('\uFEFF' + JSON.stringify(old));
    expect(data.assets.every((a) => a.payoutsSince)).toBe(true);
    expect(data.goals).toEqual([]);
    expect(data.seededDemo).toBe(true);
    expect(exportedAt).toBeUndefined();
    expect(migrate(data)).toEqual(data);
  });

  it.each([
    ['не JSON', 'привет'],
    ['обрезан', serializeBackup(emptyAppData(), {}).slice(0, -20)],
    ['чужой JSON', '{"foo":1}'],
    ['null', 'null'],
    ['актив без полей', without({ assets: [{}] })],
    ['актив null', without({ assets: [null] })],
    ['сумма строкой', without({ assets: [{ ...fullData().assets[0], amount: '100' }] })],
    ['битая дата', without({ assets: [{ ...fullData().assets[0], openDate: '2026-99-99' }] })],
    ['незнакомая валюта', without({ assets: [{ ...fullData().assets[0], currency: 'XXX' }] })],
    ['битая корректировка', without({ assets: [{ ...fullData().assets[0], balanceAdjustments: [{ date: null, amount: 1 }] }] })],
    ['цели не список', without({ goals: {} })],
    ['новее приложения', without({ schemaVersion: 999 })],
  ])('отказывает: %s', (_, text) => {
    expect(() => parseBackup(text)).toThrow();
  });

  it('называет повреждённую запись', () => {
    expect(() => parseBackup(without({ assets: [{ ...fullData().assets[0], amount: null }] }))).toThrow('«Подушка');
  });

  it('имя файла по местной дате', () => {
    expect(backupFileName(new Date(2026, 11, 22, 0, 30))).toBe('capflow-backup-2026-12-22.json');
  });
});
