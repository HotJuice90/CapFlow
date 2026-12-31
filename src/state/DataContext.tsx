import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { Organization, TaxYearRecord } from '@/domain/types';
import { repository } from '@/storage/repository';
import { appAlert } from '@/lib/dialog';
import { saveAccount } from './cash';
import { setReceipt } from '@/domain/iisRefund';
import { type AppData, emptyAppData } from '@/storage/types';
import { buildDemoData } from '@/data/seed';
import { findBankByName } from '@/domain/banks';
import { fetchCbrRates } from '@/rates/cbr';
import { currentKeyRate, fetchKeyRateHistory, mergeKeyRateHistory, EARLIEST_DATE } from '@/rates/keyRate';
import { KEY_RATE_HISTORY } from '@/domain/keyRateHistory';
import { syncMeetings } from './actions/syncMeetings';
import { shouldSyncKeyRate } from '@/domain/keyRateMeetings';
import { computeTaxYearRecord } from './selectors';
import { setAbbreviateMillionsDefault, setKopecksDefault } from '@/format';
import { useAssetActions, type AssetActions } from './actions/useAssetActions';
import { useCatalogActions, type CatalogActions } from './actions/useCatalogActions';
import { useFreeCapitalActions, type FreeCapitalActions } from './actions/useFreeCapitalActions';
import { useGoalActions, type GoalActions } from './actions/useGoalActions';
import { useRatesActions, appendSnapshot, type RatesActions } from './actions/useRatesActions';
import { useSettingsActions, type SettingsActions } from './actions/useSettingsActions';
import type { Persist } from './actions/persist';

const RATES_TTL_MS = 22 * 3600 * 1000; // ~раз в сутки
// Ключевая ставка меняется раз в несколько недель, но СВЕРЯТЬСЯ с ЦБ надо
// регулярно: иначе «действует с июня» на экране неотличимо от «мы с июня не
// смотрели», и человек не знает, актуальны ли цифры.
const KEY_RATE_TTL_MS = 7 * 24 * 3600 * 1000;

interface DataContextValue extends AssetActions, CatalogActions, FreeCapitalActions, GoalActions, RatesActions, SettingsActions {
  data: AppData;
  loading: boolean;
  hasDemo: boolean;
  reload: () => Promise<void>;
  saveReceipt: (year: number, previous?: AppData['freeCapitalEntries'][number], payment?: import('@/domain/iis').IisMovement) => Promise<void>;
  saveIis: (iis: AppData['iis']) => Promise<void>;
}

const DataContext = createContext<DataContextValue | null>(null);

/**
 * Сопоставляет лого банка организациям, у которых оно ещё не задано, по точному
 * совпадению названия («Альфа-Банк» → alfa). Чинит и старые демо-данные, засеянные
 * до появления лого банков, и организации, которые пользователь создал вручную
 * с названием банка, не выбирая его через пикер.
 */
function linkBankLogos(orgs: Organization[]): { orgs: Organization[]; changed: boolean } {
  let changed = false;
  const next = orgs.map((o) => {
    if (o.logo) return o;
    const bank = findBankByName(o.name);
    if (!bank) return o;
    changed = true;
    return { ...o, logo: bank.id };
  });
  return { orgs: next, changed };
}

function withDemo(base: AppData): AppData {
  const demo = buildDemoData();
  return {
    ...base,
    organizations: [...base.organizations, ...demo.organizations],
    instruments: [...base.instruments, ...demo.instruments],
    assets: [...base.assets, ...demo.assets],
    seededDemo: true,
  };
}

/**
 * Дозаполняет taxYearRecords за уже ЗАКОНЧИВШИЕСЯ годы, которых там ещё нет
 * (текущий год никогда не трогаем — он фиксируется только на следующий год).
 * Чистая функция: если добавлять нечего — возвращает ТОТ ЖЕ объект (по ссылке),
 * это используется как признак «ничего не изменилось» и в reload(), и в эффекте.
 */
function ensureTaxYearRecords(data: AppData): AppData {
  const currentYear = new Date().getFullYear();
  const realAssets = data.assets.filter((a) => !a.isDemo);
  if (realAssets.length === 0) return data;
  const existingYears = new Set(data.taxYearRecords.map((r) => r.year));
  const earliestYear = Math.min(...realAssets.map((a) => parseInt(a.openDate.slice(0, 4), 10)));
  const newRecords: TaxYearRecord[] = [];
  for (let y = earliestYear; y < currentYear; y++) {
    if (!existingYears.has(y)) newRecords.push(computeTaxYearRecord(data, y));
  }
  if (newRecords.length === 0) return data;
  return { ...data, taxYearRecords: [...data.taxYearRecords, ...newRecords] };
}

export function DataProvider({ children }: { children: React.ReactNode }) {
  const [data, setData] = useState<AppData>(emptyAppData());
  const [loading, setLoading] = useState(true);

  /**
   * Актуальные данные для апдейтеров. Нужен именно ref, а не `data` из рендера:
   * два persist подряд из одного обработчика происходят ДО следующего рендера,
   * и по стейту второй увидел бы состояние «до первого» (см. ./actions/persist).
   */
  const dataRef = useRef(data);

  const persist = useCallback<Persist>(async (update) => {
    const next = update(dataRef.current);
    // Апдейтер вернул то же самое (например, отказ по guard'у) — писать нечего.
    if (next === dataRef.current) return;
    dataRef.current = next;
    setData(next);
    await repository.save(next);
  }, []);

  /** Загрузка/замена состояния мимо persist — ref обязан ехать вместе с ним. */
  const applyLoaded = useCallback((next: AppData) => {
    dataRef.current = next;
    setData(next);
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    let loaded = await repository.load();
    const failure = repository.loadFailure();
    // Демо сеем ТОЛЬКО когда данные действительно прочитались. Иначе неудачная
    // загрузка выглядит как первый запуск, поверх неё ложится демо-портфель и
    // сохраняется — именно так настоящие данные и терялись безвозвратно.
    if (!loaded.seededDemo && !failure) {
      loaded = withDemo(loaded);
      await repository.save(loaded);
    }
    // догоняем лого банков для организаций, созданных до этой фичи
    const { orgs: linkedOrgs, changed: logosChanged } = linkBankLogos(loaded.organizations);
    if (logosChanged) {
      loaded = { ...loaded, organizations: linkedOrgs };
      await repository.save(loaded);
    }
    // фиксируем налоговую статистику за уже законченные годы, если её ещё нет
    const withTaxYears = ensureTaxYearRecords(loaded);
    if (withTaxYears !== loaded) {
      loaded = withTaxYears;
      await repository.save(loaded);
    }
    applyLoaded(loaded);
    setLoading(false);

    if (failure) {
      appAlert(
        'Не удалось прочитать данные',
        failure.kind === 'parse'
          ? 'Файл с данными повреждён. Его копия сохранена: «Настройки → Аварийная копия».'
          : 'Файл с данными не открылся, но его полная копия сохранена. Восстановите данные: «Настройки → Аварийная копия».',
      );
    }

    // авто-обновление курсов ЦБ раз в сутки (не блокирует UI)
    const age = loaded.ratesUpdatedAt
      ? Date.now() - new Date(loaded.ratesUpdatedAt).getTime()
      : Infinity;
    if (age > RATES_TTL_MS) {
      void (async () => {
        try {
          const fetched = await fetchCbrRates();
          await persist((prev) => {
            const rates = { ...prev.rates, ...fetched };
            return {
              ...prev,
              rates,
              ratesUpdatedAt: new Date().toISOString(),
              ratesHistory: appendSnapshot(prev.ratesHistory, rates),
            };
          });
        } catch {
          // офлайн / ЦБ недоступен — оставляем последние известные курсы
        }
      })();
    }

    if (failure) return;
    void (async () => {
      const meetings = await syncMeetings(persist, loaded.meetingCalendar);
      const latest = dataRef.current;
      const checked = latest.keyRateUpdatedAt;
      const ageMs = checked ? Date.now() - Date.parse(checked) : Infinity;
      if (ageMs > KEY_RATE_TTL_MS || shouldSyncKeyRate(checked, new Date(), meetings)) {
        try {
          const stored = latest.keyRateHistory.length > 0 ? latest.keyRateHistory : KEY_RATE_HISTORY;
          const fetched = await fetchKeyRateHistory(stored[0]?.date ?? EARLIEST_DATE);
          await persist((prev) => {
            const base = prev.keyRateHistory.length > 0 ? prev.keyRateHistory : KEY_RATE_HISTORY;
            const merged = mergeKeyRateHistory(base, fetched);
            return {
              ...prev,
              keyRateHistory: merged,
              // Отметку ставим даже когда ставка не изменилась: смысл именно
              // в том, что мы СВЕРИЛИСЬ, а не в том, что что-то приехало.
              keyRateUpdatedAt: new Date().toISOString(),
              params: { ...prev.params, keyRate: currentKeyRate(merged) },
            };
          });
        } catch {
          // офлайн / ЦБ недоступен — оставляем последнюю известную историю
        }
      }
    })();
  }, [applyLoaded, persist]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Синхронизируем дефолт formatMoney с настройкой — иначе саб-компонентам без
  // доступа к useData (Stat, EarnedStripe и т.п.) пришлось бы прокидывать это пропсами.
  // Важно: делаем это прямо в рендере, а не в useEffect — эффекты родителя выполняются
  // ПОСЛЕ рендера детей, так что при переключении тумблера дети успевали бы отрендериться
  // со старым значением (отставание на один тик, тумблер и цифры на экране расходились).
  setAbbreviateMillionsDefault(data.settings.abbreviateMillions);
  setKopecksDefault(data.settings.kopecks);

  // Догоняем годовую налоговую статистику реактивно (не только при полном
  // перезапуске приложения) — иначе актив, добавленный задним числом в уже
  // запущенном приложении, «повиснет» без записи до следующего рестарта.
  useEffect(() => {
    if (loading) return;
    if (ensureTaxYearRecords(data) !== data) void persist(ensureTaxYearRecords);
  }, [data, loading, persist]);

  const assetActions = useAssetActions(persist);
  const catalogActions = useCatalogActions(persist);
  const freeCapitalActions = useFreeCapitalActions(persist);
  const goalActions = useGoalActions(persist);
  const ratesActions = useRatesActions(data, persist);
  const settingsActions = useSettingsActions(persist);

  const hasDemo = useMemo(() => data.assets.some((a) => a.isDemo), [data.assets]);

  const value = useMemo(
    () => ({
      data,
      loading,
      hasDemo,
      reload,
      saveReceipt: (year: number, previous?: AppData['freeCapitalEntries'][number], payment?: import('@/domain/iis').IisMovement) =>
        persist(prev => setReceipt(prev, year, previous, payment)),
      saveIis: (iis: AppData['iis']) => persist(prev => saveAccount(prev, iis)),
      ...assetActions,
      ...catalogActions,
      ...freeCapitalActions,
      ...goalActions,
      ...ratesActions,
      ...settingsActions,
    }),
    [data, loading, hasDemo, persist, reload, assetActions, catalogActions, freeCapitalActions, goalActions, ratesActions, settingsActions],
  );

  return <DataContext.Provider value={value}>{children}</DataContext.Provider>;
}

export function useData(): DataContextValue {
  const ctx = useContext(DataContext);
  if (!ctx) throw new Error('useData must be used within DataProvider');
  return ctx;
}
