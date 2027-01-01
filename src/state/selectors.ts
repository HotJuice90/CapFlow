import type { Asset, AssetView, CurrencyCode, FinancialInstrument, Goal, Organization, PayoutRecord, Snapshot, TaxYearRecord } from '@/domain/types';
import { addDays, accrualSeries, calculate, paidIncomeSeries, paidOutBeforeEnd, payoutBoundaryDates, yearSegments, AGENT_REGIME_FROM, calcAssetTax, calcTax, daysInYear, diffDays, DEPOSIT_TAX_EXEMPT_YEARS, FLAT_RATE, isAgentYear, isPlatformTaxed, parseLocal } from '@/calc';
import type { AppData } from '@/storage/types';
import type { KeyRatePoint } from '@/domain/keyRateHistory';
import { tokens } from '@/theme';
import { uid } from '@/utils/id';
import { CURRENCY_SYMBOL, pluralDays } from '@/format';
import { maxKeyRateForYear } from '@/rates/keyRate';
import { buildHistoryItems, closedDateFallback, convert, crossRate, effectiveRate, startOfDay, type HistoryItem } from './base';
import { capPlan, dataForYear, frozenYearParams, payoutTax, taxContextFor, taxCurve, taxFreeLimitOf, taxParamsIn, taxYear as taxYearOf, type TaxPoint } from './taxYear';

export { convert, crossRate, effectiveRate } from './base';

export function iisCapital(data: AppData): number {
  const values = data.iis?.valuations;
  return values?.length ? convert(values[values.length - 1].amount, 'RUB', data) : 0;
}

const CURRENCY_COLOR: Record<string, string> = {
  RUB: '#62709C',
  USD: '#3E63DD',
  EUR: '#9A6DD7',
  TRY: '#F2A900',
  KZT: '#1FA971',
  BYN: '#D7263D',
  CNY: '#E5478B',
  INR: '#FF9933',
  AED: '#00843D',
  BRL: '#009C3B',
};

/** Баланс свободных денег вне активов — сумма ленты движений в defaultCurrency.
 *  Заменяет старый ручной manualTotalCapital (единое число, которое пользователь
 *  перепечатывал) — теперь это настоящая сумма записей, а не производная разница. */
export function freeCapitalBalance(data: AppData): number {
  return data.freeCapitalEntries.reduce((sum, e) => sum + convert(e.amount, e.currency, data), 0);
}

/** Активы в статусе active, развёрнутые в AssetView с расчётами. */
/**
 * Кэш представлений: почти каждый селектор начинает с buildAssetViews, а на
 * одном экране их вызывается с десяток — и каждый заново прогонял движок по
 * всем активам. Ключ — сам объект данных (WeakMap: новая версия данных после
 * persist делает старую запись мусором автоматически) плюс календарный день,
 * потому что от него зависят все расчёты.
 */
const viewsCache = new WeakMap<AppData, Map<number, AssetView[]>>();

export function buildAssetViews(data: AppData, now: Date = new Date()): AssetView[] {
  const dayKey = Math.floor(
    Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86_400_000,
  );
  let byDay = viewsCache.get(data);
  if (!byDay) {
    byDay = new Map();
    viewsCache.set(data, byDay);
  }
  const hit = byDay.get(dayKey);
  if (hit) return hit;
  const built = buildAssetViewsUncached(data, now);
  byDay.set(dayKey, built);
  return built;
}

function buildAssetViewsUncached(data: AppData, now: Date): AssetView[] {
  const orgById = new Map(data.organizations.map((o) => [o.id, o]));
  const instrById = new Map(data.instruments.map((i) => [i.id, i]));

  const active: { asset: Asset; instrument: FinancialInstrument; organization: Organization }[] = [];
  for (const asset of data.assets) {
    if (asset.status !== 'active') continue;
    const instrument = instrById.get(asset.instrumentId);
    if (!instrument) continue;
    const organization = orgById.get(instrument.organizationId);
    if (!organization) continue;
    active.push({ asset, instrument, organization });
  }

  // Необлагаемый лимит (ст. 214.2 НК) — льгота на процентный доход, который
  // человек декларирует и платит САМ. Активы с taxWithheldByBank (площадка
  // удерживает налог сама, свой правовой режим) в этом дележе не участвуют
  // вообще — ни занимают лимит своим доходом, ни получают долю от него
  // (см. calcAssetTax — для них считается плоско, без лимита в принципе).
  const selfReported = active.filter(({ asset }) => !asset.taxWithheldByBank);
  const byOpenDate = [...selfReported].sort((a, b) => {
    const d = a.asset.openDate.localeCompare(b.asset.openDate);
    return d !== 0 ? d : a.asset.id.localeCompare(b.asset.id);
  });
  // Лимит делится ПО ГОДАМ: у срочного с переходом через год свой доход в
  // каждом году (годовой сегмент), и каждый год занимает лимит только своего
  // года. Иначе вклад 2026—2027 занимал бы лимит дважды (годовую ставку целиком
  // в каждом из годов). Бессрочный — «сумма × ставка» в любом году.
  const nowYear = now.getFullYear();
  const limitUsedById = new Map<string, number>();
  const limitUsedByYearById = new Map<string, Record<number, number>>();
  let perpetualUsed = 0;
  const termUsedByYear = new Map<number, number>();
  for (const { asset, instrument } of byOpenDate) {
    const incomes = annualIncomesByYear(asset, instrument, data, now);
    const usedAt = (y: number) => perpetualUsed + (termUsedByYear.get(y) ?? 0);
    limitUsedById.set(asset.id, usedAt(nowYear));
    if (incomes) {
      const byYear: Record<number, number> = {};
      for (const y of incomes.keys()) byYear[y] = usedAt(y);
      limitUsedByYearById.set(asset.id, byYear);
      for (const [y, inc] of incomes) {
        // Облигации и ЦФА с 2027 года лимит не занимают (см. isPlatformTaxed).
        if (isPlatformTaxed(asset, instrument, y)) continue;
        termUsedByYear.set(y, (termUsedByYear.get(y) ?? 0) + inc);
      }
    } else {
      perpetualUsed += convert((asset.amount * asset.rate) / 100, asset.currency, data);
    }
  }
  return active.map(({ asset, instrument, organization }) => ({
    asset,
    instrument,
    organization,
    // Лимиты и ставки по годам — taxContextFor: прошедшие годы по истории
    // ключевой, 2026 из настроек, с 2027 по максимуму предыдущего года.
    derived: calculate(asset, instrument, data.params, now, limitUsedById.get(asset.id) ?? 0,
      taxContextFor(data, asset, now, limitUsedByYearById.get(asset.id), limitUsedById.get(asset.id))),
  }));
}

/**
 * Доход срочного актива по календарным годам (год → доход в базовой валюте) —
 * годовые сегменты движка (yearSegments), а не «ставка × дни/365». Для
 * бессрочного undefined: у него нет срока, доход любого года — «сумма × ставка».
 */
function annualIncomesByYear(
  asset: Asset,
  instrument: FinancialInstrument,
  data: AppData,
  now: Date,
): Map<number, number> | undefined {
  if (instrument.behavior !== 'term' || !asset.endDate) return undefined;
  const out = new Map<number, number>();
  for (const seg of yearSegments(asset, instrument, { from: asset.openDate, to: asset.endDate }, now)) {
    out.set(seg.year, convert(seg.income, asset.currency, data));
  }
  return out;
}

/**
 * Найти AssetView конкретного актива по id НАПРЯМУЮ, в обход фильтров
 * buildAssetViews — чтобы страница актива всегда открывалась, даже если в
 * списках/сводках он сейчас не показывается (закрыт или архивный).
 */
export function findAssetView(data: AppData, id: string | undefined, now: Date = new Date()): AssetView | undefined {
  if (!id) return undefined;
  const fromCurrent = buildAssetViews(data, now).find((v) => v.asset.id === id);
  if (fromCurrent) return fromCurrent;
  const asset = data.assets.find((a) => a.id === id);
  if (!asset) return undefined;
  const instrument = data.instruments.find((i) => i.id === asset.instrumentId);
  if (!instrument) return undefined;
  const organization = data.organizations.find((o) => o.id === instrument.organizationId);
  if (!organization) return undefined;
  // Закрыт/архивирован — деньги ушли, дальше проценты не идут. Считаем на дату
  // закрытия, а не на «сейчас» — иначе открытый закрытый актив показывал бы
  // бесконечно растущий доход, как будто он всё ещё работает. closedDate —
  // новое поле (см. useAssetActions), для старых записей без него — дата
  // последнего снимка.
  const closedIso = asset.closedDate ?? closedDateFallback(data, asset.id);
  const asOf = closedIso ? parseLocal(closedIso) : now;
  return { asset, instrument, organization, derived: calculate(asset, instrument, data.params, asOf, 0, taxContextFor(data, asset, asOf)) };
}

/** Дата закрытия актива: явное поле, а у старых записей — дата последнего снимка. */
export function assetClosedDate(data: AppData, asset: Asset): string | undefined {
  if (asset.status === 'active') return undefined;
  return asset.closedDate ?? closedDateFallback(data, asset.id);
}

export interface PortfolioSummary {
  workingCapital: number;
  incomePerDay: number;
  incomePerMonth: number;
  avgRate: number;
  keyRate: number;
  premiumToKeyRate: number;
}

/** Для оценки срока до лимита нужен только текущий темп, без месячных прогнозов. */
export function bankIncomePerDay(data: AppData, now: Date = new Date()): number {
  return buildAssetViews(data, now).reduce((sum, v) =>
    isPlatformTaxed(v.asset, v.instrument, now.getFullYear()) ? sum
      : sum + convert(v.derived.incomePerDay, v.asset.currency, data), 0);
}

export function portfolioTotals(data: AppData, now: Date = new Date()) {
  const views = buildAssetViews(data, now);
  let workingCapital = 0;
  let incomePerDay = 0;
  let weightedRate = 0;

  for (const v of views) {
    const c = v.asset.currency;
    // Честная стоимость (тело с корректировками + начисленное), не сумма открытия —
    // капитал на главной должен расти день ото дня вместе с доходом.
    const cap = convert(v.derived.currentValue, c, data);
    workingCapital += cap;
    incomePerDay += convert(v.derived.incomePerDay, c, data);
    weightedRate += v.derived.currentRate * cap;
  }

  const avgRate = workingCapital > 0 ? weightedRate / workingCapital : 0;

  return {
    workingCapital,
    incomePerDay,
    avgRate,
    keyRate: data.params.keyRate,
    premiumToKeyRate: avgRate - data.params.keyRate,
  };
}

export function portfolioSummary(data: AppData, now: Date = new Date()): PortfolioSummary {
  const totals = portfolioTotals(data, now);
  // Тот же движок, что и «Прогноз за месяц» на календаре (monthlyIncomeForecast) —
  // не incomePerDay×daysInMonth: та формула не видит скачков капитализации
  // внутри месяца, из-за чего числа на главной и на календаре расходились.
  const incomePerMonth = monthlyIncomeForecast(data, now.getFullYear(), now.getMonth())
    .reduce((sum, d) => sum + d.total, 0);

  return { ...totals, incomePerMonth };
}

function typeLabel(typeId: string): string {
  if (typeId === 'deposit') return 'Вклады';
  if (typeId === 'savings') return 'Накопительные счета';
  if (typeId === 'bond') return 'Облигации';
  return 'ЦФА';
}

export interface TypeGroup {
  typeId: string;
  label: string;
  color: string;
  capital: number;
  incomePerMonth: number;
  share: number;
  count: number;
}

/** Группировка работающего капитала по типу инструмента (для блока на главной). */
export function groupByInstrumentType(
  data: AppData,
  now: Date = new Date(),
): { groups: TypeGroup[]; total: number } {
  const views = buildAssetViews(data, now);
  const map = new Map<string, TypeGroup>();
  let total = 0;
  for (const v of views) {
    const c = v.asset.currency;
    const cap = convert(v.derived.currentValue, c, data);
    total += cap;
    const typeId = v.instrument.typeId;
    const g =
      map.get(typeId) ??
      {
        typeId,
        label: typeLabel(typeId),
        color: tokens.category[typeId] ?? tokens.accent.base,
        capital: 0,
        incomePerMonth: 0,
        share: 0,
        count: 0,
      };
    g.capital += cap;
    g.incomePerMonth += convert(v.derived.incomePerMonth, c, data);
    g.count += 1;
    map.set(typeId, g);
  }
  const groups = [...map.values()]
    .map((g) => ({ ...g, share: total > 0 ? g.capital / total : 0 }))
    .sort((a, b) => b.capital - a.capital);
  return { groups, total };
}

// ---------- Аналитика ----------

export interface DistGroup {
  key: string;
  label: string;
  color: string;
  capital: number;
  incomePerDay: number;
  incomePerMonth: number;
  avgRate: number;
  share: number;
  count: number;
}

function distribution(
  data: AppData,
  views: AssetView[],
  keyFn: (v: AssetView) => string,
  labelFn: (v: AssetView) => string,
  colorFn: (v: AssetView) => string,
): { groups: DistGroup[]; total: number } {
  const map = new Map<string, DistGroup & { weightedRate: number }>();
  let total = 0;
  for (const v of views) {
    const c = v.asset.currency;
    const cap = convert(v.derived.currentValue, c, data);
    total += cap;
    const key = keyFn(v);
    const g =
      map.get(key) ??
      {
        key,
        label: labelFn(v),
        color: colorFn(v),
        capital: 0,
        incomePerDay: 0,
        incomePerMonth: 0,
        avgRate: 0,
        share: 0,
        count: 0,
        weightedRate: 0,
      };
    g.capital += cap;
    g.incomePerDay += convert(v.derived.incomePerDay, c, data);
    g.incomePerMonth += convert(v.derived.incomePerMonth, c, data);
    g.weightedRate += v.derived.currentRate * cap;
    g.count += 1;
    map.set(key, g);
  }
  const groups = [...map.values()]
    .map(({ weightedRate, ...g }) => ({
      ...g,
      avgRate: g.capital > 0 ? weightedRate / g.capital : 0,
      share: total > 0 ? g.capital / total : 0,
    }))
    .sort((a, b) => b.capital - a.capital);
  return { groups, total };
}

export function distributionByType(data: AppData, now: Date = new Date()) {
  const views = buildAssetViews(data, now);
  return distribution(
    data,
    views,
    (v) => v.instrument.typeId,
    (v) => typeLabel(v.instrument.typeId),
    (v) => tokens.category[v.instrument.typeId] ?? tokens.accent.base,
  );
}

export function distributionByOrg(data: AppData, now: Date = new Date()) {
  const views = buildAssetViews(data, now);
  return distribution(
    data,
    views,
    (v) => v.organization.id,
    (v) => v.organization.name,
    (v) => v.organization.color,
  );
}

export function distributionByCurrency(data: AppData, now: Date = new Date()) {
  const views = buildAssetViews(data, now);
  return distribution(
    data,
    views,
    (v) => v.asset.currency,
    (v) => v.asset.currency,
    (v) => CURRENCY_COLOR[v.asset.currency] ?? tokens.accent.base,
  );
}

export interface AnalyticsSummary {
  totalCapital: number;
  incomePerDay: number;
  incomePerMonth: number;
  incomePerYear: number;
  accrued: number;
  /** Из accrued — только активы БЕЗ taxWithheldByBank: именно они делят необлагаемый
   *  лимит (льгота — для тех, кто платит сам, см. calcAssetTax). */
  selfAccrued: number;
  /** Доход «доплатить самому» за календарный год целиком: факт + ~ прогноз до
   *  31 декабря (assetYearIncomes). Разница с selfAccrued — сколько лимита ещё
   *  съест прогнозируемый доход до конца года. */
  selfAnnual: number;
  /** Текущий темп дохода в день по активам «доплатить самому» — для оценки,
   *  когда кончится необлагаемый лимит. */
  selfIncomePerDay: number;
  taxYear: number;
  /** Налог на уже накопленный (не прогнозный) доход сверх лимита — на сегодня. */
  taxAccrued: number;
  /** Из taxAccrued — доля активов с флагом «удержит банк сам», уже на сегодня. */
  taxAccruedWithheld: number;
  /** Из taxAccrued — доля активов БЕЗ флага: доплатить самому, уже на сегодня. */
  taxAccruedSelf: number;
  /** Из taxYear — доля активов с флагом «удержит банк сам». */
  taxYearWithheld: number;
  /** Из taxYear — доля активов БЕЗ флага: это придётся доплатить самому. */
  taxYearSelf: number;
  /** Прогноз за год БЕЗ учёта необлагаемого лимита («грязный» налог — та же
   *  методика, что и в списке «Налог по инструментам» на экране аналитики,
   *  чтобы сумма списка совпадала с заголовком карточки, а не с net-цифрой
   *  taxYear, которая после вычета лимита может занижать реальную сумму
   *  «на бумаге» до одного актива из трёх). Для «отложить на налог» на
   *  Главной по-прежнему используем net-версию (taxYearSelf/taxAccruedSelf) —
   *  там лимит учитывать НУЖНО, это честная рекомендация «сколько реально
   *  причитается», а не сумма по списку. */
  taxYearGross: number;
  taxYearSelfGross: number;
  /** Тот же «грязный» приём для «набежало на сегодня» — см. taxYearGross. */
  taxAccruedGross: number;
  /** Реально удержанный банками налог (BalanceAdjustment.taxWithheld) — по ВСЕМ
   *  активам, включая закрытые/архивные: факт, не оценка. */
  taxPaidTotal: number;
  /** То же, но только удержания с датой в текущем календарном году — в пару к
   *  taxAccruedWithheld (он тоже за год). Иначе с 1 января прошлогодние
   *  удержания вычитались бы из налога нового года. */
  taxPaidYear: number;
  netYear: number;
  avgRate: number;
  keyRate: number;
  premiumToKeyRate: number;
  incomePerMillionYear: number;
  topInstrument?: { name: string; org: string; incomePerDay: number };
  topOrganization?: { name: string; incomePerDay: number };
}

interface ClosedThisYearSnapshot {
  snapshot: Snapshot;
  asset: Asset;
  instrument: FinancialInstrument;
  closedAt: Date;
}

export interface ClosedYearContribution {
  asset: Asset;
  instrument: FinancialInstrument;
  /** Реально заработано этим активом В ЭТОМ календарном году (delta accrued
   *  между началом года/датой открытия и датой закрытия — не прогноз). */
  realized: number;
}


export interface AssetYearIncome {
  asset: Asset;
  instrument: FinancialInstrument;
  /** Заработано с 1 января по сегодня (или по дату закрытия, если закрыт). */
  fact: number;
  /** Прогноз с сегодня до конца года (или до конца срока). У закрытых 0. */
  remaining: number;
  /** fact + remaining — доход за календарный год. */
  annual: number;
  /** Налоговая база года (НК: проценты, ВЫПЛАЧЕННЫЕ в этом году) — с 1 января
   *  по сегодня. Отличается от fact: у вклада с выплатой в конце срока доход
   *  начисляется сейчас, а облагается в году выплаты. */
  taxableFact: number;
  /** Налоговая база за весь календарный год (выплаты до 31 декабря включительно). */
  taxableAnnual: number;
  /** Налог платишь сам (актив делит необлагаемый лимит). */
  self: boolean;
  /** Актив уже закрыт/архивирован — в этом году он больше ничего не заработает. */
  closed: boolean;
}

/**
 * Календарный доход по каждому активу: ФАКТ (с 1 января по сегодня) плюс
 * ОСТАТОК (с сегодня до конца года). Единственный источник для всего, что
 * считает год — и для факта, и для прогноза.
 *
 * Раньше факт и прогноз ходили разными путями: прогноз брал активные активы
 * через buildAssetViews, а закрытые добирал из СНИМКОВ
 * (closedThisYearSnapshots). Пути расходились по четырём независимым причинам:
 * снимок мог быть помечен excludeFromAnalytics; актив мог вообще не иметь
 * снимка; дата закрытия бралась как момент нажатия кнопки, а не выбранная
 * пользователем `closedDate`; и считалось по слепку актива, а не по текущей
 * записи. Поэтому берём закрытые оттуда же, откуда их берёт график, —
 * buildHistoryItems.
 *
 * Прогноз — начисление движка с сегодня до конца года, а не «баланс × ставка»:
 * та формула не видела процентов на проценты и порога суммы.
 */
export function assetYearIncomes(data: AppData, now: Date = new Date()): AssetYearIncome[] {
  const { items } = buildHistoryItems(data, now);
  const yearStart = new Date(now.getFullYear(), 0, 1);
  const yearEnd = new Date(now.getFullYear() + 1, 0, 1);
  const out: AssetYearIncome[] = [];

  for (const { asset, instrument, openDate, closedAt } of items) {
    const from = openDate > yearStart ? openDate : yearStart;
    const factEnd = closedAt && closedAt < now ? closedAt : now;

    let fact = 0;
    if (factEnd > from) {
      const a1 = calculate(asset, instrument, data.params, factEnd, 0).accrued;
      const a0 = calculate(asset, instrument, data.params, from, 0).accrued;
      fact = convert(a1 - a0, asset.currency, data);
    }

    let remaining = 0;
    if (!closedAt) {
      const endDate = asset.endDate ? parseLocal(asset.endDate) : null;
      const upper = endDate && endDate < yearEnd ? endDate : yearEnd;
      // Доход (начисление) до конца года или срока — движком и у бессрочных: он
      // знает про проценты на проценты и порог суммы. Налоговая база — отдельно,
      // по выплатам (taxableAnnual ниже).
      if (upper > now) {
        const [p0, p1] = accrualSeries(asset, instrument, [now, upper]);
        remaining = convert(Math.max(0, p1.accrued - p0.accrued), asset.currency, data);
      }
    }

    // Налоговая база — выплаты: факт до сегодня и весь год. Закрытый платит
    // всё в день закрытия; у бессрочного будущие выплаты — по текущему балансу.
    const [paid0, paidNow, paidYear] = paidIncomeSeries(asset, instrument, [yearStart, now, yearEnd], closedAt ?? undefined);
    const taxableFact = convert(Math.max(0, paidNow - paid0), asset.currency, data);
    const taxableAnnual = convert(Math.max(0, paidYear - paid0), asset.currency, data);

    if (fact <= 0 && remaining <= 0 && taxableAnnual <= 0) continue;
    out.push({
      asset, instrument, fact, remaining, annual: fact + remaining,
      taxableFact, taxableAnnual,
      self: !isPlatformTaxed(asset, instrument, now.getFullYear()),
      closed: !!closedAt,
    });
  }
  return out;
}

export interface TaxByInstrumentRow {
  key: string;
  name: string;
  typeId: FinancialInstrument['typeId'];
  organizationId: string;
  /** Прогноз/итог за год — для срочных и закрытых это уже финальная, точная
   *  цифра (весь их этот-годовой срок известен наперёд). */
  tax: number;
  /** Из tax: удержит банк или площадка. */
  withheld: number;
  /** Из tax: доплатить самому (с 2027 года — доля в общей доплате). */
  toPay: number;
  /** Только для АКТИВНЫХ бессрочных (без фиксированного срока) — реально
   *  накопленный (не прогнозный) налог с начала года по сегодня. У срочных и
   *  закрытых своего «на сегодня» нет: их `tax` и так точная финальная сумма,
   *  дублировать нечего. */
  taxToDate?: number;
  /** Актив закрыт/архивирован: в списке такие уходят под отдельную свёрнутую
   *  строку, чтобы не разрастаться полотном среди действующих. */
  closed: boolean;
  /** Срочный (известна дата окончания) или уже закрытый актив — сумма налога
   *  за год ФИКСИРОВАНА (весь срок известен наперёд), в отличие от бессрочных,
   *  где `tax` — экстраполяция «если ставка продержится весь год». UI рисует
   *  замочек рядом с суммой. */
  fixed: boolean;
}

/**
 * ГРЯЗНЫЙ налог по каждому инструменту (активу) ЗА ЭТОТ ГОД — доход × ставка
 * НДФЛ, БЕЗ учёта общего необлагаемого лимита (тот делится между активами не
 * попунктно, а как получится — «сколько именно с этого вклада» без лимита
 * посчитать честно нельзя, поэтому тут просто ставка на доход; лимит уже
 * учтён в самом прогнозе выше по карточке). Доход — тот же, что в
 * incomePerYear/taxYear (thisYearTaxableIncome/closedThisYearContributions),
 * не derived.tax (тот на весь срок вклада, для срочных завышает в разы).
 *
 * Для активных БЕССРОЧНЫХ инструментов (нет known endDate — прогноз годовой
 * суммы это экстраполяция «если ставка продержится весь год», а не факт)
 * добавляем taxToDate — сколько РЕАЛЬНО набежало с начала года по сегодня,
 * чтобы не путать прогноз с фактом: раньше оба писались одним числом.
 */
export function taxByInstrument(data: AppData, now: Date = new Date()): TaxByInstrumentRow[] {
  const rate = data.params.taxRate / 100;
  // С 2027 года налог строки — её доля в общем расчёте года (удержано банком
  // плюс доплата), поэтому список сходится с итогом и лимит в нём уже учтён.
  const agent = isAgentYear(now.getFullYear()) ? taxYearOf(data, now.getFullYear(), now) : undefined;
  const parts = (p: TaxPoint, id: string) => p.byAsset.get(id) ?? { withheld: 0, toPay: 0 };
  return assetYearIncomes(data, now)
    .filter((r) => r.taxableAnnual > 0)
    .map((r) => {
      // «Зафиксирован» — когда доход за год уже не изменится: срочный с
      // известным сроком либо уже закрытый актив.
      const fixed = r.remaining <= 0 || (r.instrument.behavior === 'term' && !!r.asset.endDate);
      const full = agent && parts(agent.full, r.asset.id);
      const fact = agent && parts(agent.fact, r.asset.id);
      const taxFact = fact ? fact.withheld + fact.toPay : r.taxableFact * rate;
      return {
        key: r.asset.id,
        name: r.asset.title ? `${r.instrument.name} · ${r.asset.title}` : r.instrument.name,
        typeId: r.instrument.typeId,
        organizationId: r.instrument.organizationId,
        tax: full ? full.withheld + full.toPay : r.taxableAnnual * rate,
        withheld: full ? full.withheld : r.self ? 0 : r.taxableAnnual * rate,
        toPay: full ? full.toPay : r.self ? r.taxableAnnual * rate : 0,
        // Факт «на сегодня» — ТОЛЬКО для бессрочных. У срочного набежавшее не
        // соответствует ничему реальному: забрать эти деньги посреди срока без
        // потери процентов нельзя, поэтому показывать «уже набежало» нечестно.
        // У бессрочного наоборот: снял в любой день — банк начислил на эту
        // сумму, и её надо знать. У срочного значима одна цифра — итоговая,
        // она известна заранее и не меняется (замочек в UI).
        taxToDate: !fixed && r.taxableFact > 0 ? taxFact : undefined,
        fixed,
        closed: r.closed,
      };
    })
    .sort((a, b) => b.tax - a.tax);
}

export interface TaxByOrganizationRow {
  key: string;
  name: string;
  color: string;
  logo?: string;
  customImageUri?: string;
  /** См. TaxByInstrumentRow.tax — сумма той же величины по всем активам площадки. */
  tax: number;
  withheld: number;
  toPay: number;
  /** См. TaxByInstrumentRow.taxToDate — сумма только там, где она определена
   *  (у активных бессрочных); если на площадке таких нет, поля вообще не будет. */
  taxToDate?: number;
  /** См. TaxByInstrumentRow.fixed — true только если ВСЕ активы площадки
   *  фиксированные (срочные/закрытые); один бессрочный в составе площадки
   *  делает итог по ней уже не фиксированным. */
  fixed: boolean;
}

/** То же самое, что taxByInstrument, но сгруппировано по площадке (организации)
 *  вместо актива — та же методика расчёта на каждую строку перед суммированием. */
export function taxByOrganization(data: AppData, now: Date = new Date()): TaxByOrganizationRow[] {
  const orgById = new Map(data.organizations.map((o) => [o.id, o]));
  // Копим отдельно «известное на сегодня» (taxToDate у бессрочных, иначе уже
  // точный tax у срочных/закрытых — см. r.taxToDate ?? r.tax в отрисовке) и
  // «итог/прогноз за год» (просто tax) — те же две величины, что и у строки
  // актива, только суммой по всем активам площадки.
  const groups = new Map<string, { known: number; forecast: number; withheld: number; toPay: number; hasToDate: boolean; allFixed: boolean }>();
  for (const r of taxByInstrument(data, now)) {
    const g = groups.get(r.organizationId) ?? { known: 0, forecast: 0, withheld: 0, toPay: 0, hasToDate: false, allFixed: true };
    g.known += r.taxToDate ?? r.tax;
    g.forecast += r.tax;
    g.withheld += r.withheld;
    g.toPay += r.toPay;
    if (r.taxToDate !== undefined) g.hasToDate = true;
    if (!r.fixed) g.allFixed = false;
    groups.set(r.organizationId, g);
  }
  const rows: TaxByOrganizationRow[] = [];
  for (const [orgId, g] of groups) {
    const org = orgById.get(orgId);
    if (!org) continue;
    rows.push({
      key: orgId,
      name: org.name,
      color: org.color,
      logo: org.logo,
      customImageUri: org.customImageUri,
      tax: g.forecast,
      withheld: g.withheld,
      toPay: g.toPay,
      taxToDate: g.hasToDate ? g.known : undefined,
      fixed: g.allFixed,
    });
  }
  return rows.sort((a, b) => b.tax - a.tax);
}

export function analyticsSummary(data: AppData, now: Date = new Date()): AnalyticsSummary {
  const views = buildAssetViews(data, now);
  let totalCapital = 0;
  let incomePerDay = 0;
  let incomePerMonth = 0;
  let incomePerYear = 0;
  let accrued = 0;
  let weightedRate = 0;
  const selfIncomePerDay = bankIncomePerDay(data, now);
  // Доход по группам «удержит банк сам» / «доплатить самому» — это 2 разных
  // правовых режима (см. calcAssetTax), общий необлагаемый лимит делят между
  // собой только активы «доплатить самому»; «удержит банк» считается отдельно,
  // плоско, без лимита вообще — не пропорциональная прикидка, а честный расчёт.


  let topInstrument: AnalyticsSummary['topInstrument'];
  const orgIncome = new Map<string, { name: string; income: number }>();

  for (const v of views) {
    const c = v.asset.currency;
    const cap = convert(v.derived.currentValue, c, data);
    const incDay = convert(v.derived.incomePerDay, c, data);
    totalCapital += cap;
    incomePerDay += incDay;
    incomePerMonth += convert(v.derived.incomePerMonth, c, data);
    weightedRate += v.derived.currentRate * cap;
    if (!topInstrument || incDay > topInstrument.incomePerDay) {
      topInstrument = {
        name: v.asset.title ? `${v.instrument.name} · ${v.asset.title}` : v.instrument.name,
        org: v.organization.name,
        incomePerDay: incDay,
      };
    }
    const oi = orgIncome.get(v.organization.id) ?? { name: v.organization.name, income: 0 };
    oi.income += incDay;
    orgIncome.set(v.organization.id, oi);
  }

  const avgRate = totalCapital > 0 ? weightedRate / totalCapital : 0;

  /**
   * ФАКТ (что уже набежало) берём из monthlyIncomeHistory — того же селектора,
   * что рисует график «Доход по месяцам». Раньше тут была своя арифметика на
   * derived.accrued, то есть за ВСЮ ЖИЗНЬ актива, и числа между экранами
   * сходились только случайно. Правило приложения: всё показываем в рамках
   * КАЛЕНДАРНОГО года, если рядом нет переключателя «Всё время».
   *
   * Прогноз на год (taxYear*, incomePerYear) остаётся на прежней логике —
   * экстраполяции активных активов: это принципиально другая величина, и
   * сводить её с фактом нельзя.
   */
  const year = monthlyIncomeHistory(data, now.getFullYear(), now);
  // Прогноз года — из того же источника, что и факт: факт + остаток до конца
  // года по каждому активу. Раньше он шёл своим путём (активные через
  // buildAssetViews, закрытые через снимки) и расходился с фактом.
  let selfAnnual = 0;
  let withheldAnnual = 0;
  // Доход года — начисление (столбик «за год»), налог года — по выплатам (НК).
  for (const r of assetYearIncomes(data, now)) {
    incomePerYear += r.annual;
    if (r.self) selfAnnual += r.taxableAnnual;
    else withheldAnnual += r.taxableAnnual;
  }
  // Съеденный лимит — выплаченное с 1 января, а не начисленное.
  const selfAccrued = year.months.reduce((sum, m) => sum + m.paidSelf, 0);
  // accrued тоже за год: держать в одном объекте две разные оконности («за всю
  // жизнь» и «за год») — верный способ снова получить несходящиеся экраны.
  accrued = year.totalEarned;
  // Факт уплаченного — по ВСЕМ активам (даже закрытым/архивным), не только текущим
  // видам: деньги реально ушли независимо от того, жив ли актив сейчас.
  const taxPaidTotal = data.assets.reduce((sum, a) => {
    const paid = (a.balanceAdjustments ?? []).reduce((s, adj) => s + (adj.taxWithheld ?? 0), 0);
    return sum + convert(paid, a.currency, data);
  }, 0);
  const yearPrefix = String(now.getFullYear());
  const taxPaidYear = data.assets.reduce((sum, a) => {
    const paid = (a.balanceAdjustments ?? [])
      .filter((adj) => adj.date.startsWith(yearPrefix))
      .reduce((s, adj) => s + (adj.taxWithheld ?? 0), 0);
    return sum + convert(paid, a.currency, data);
  }, 0);
  const rate = data.params.taxRate / 100;
  // С 2027 года: «удержит» — банки и площадки, «самому» — доплата по ФНС.
  const agent = isAgentYear(now.getFullYear()) ? taxYearOf(data, now.getFullYear(), now).full : undefined;
  const taxYearSelf = agent ? agent.toPay : calcTax(selfAnnual, taxParamsIn(data, data.settings.defaultCurrency, now));
  const taxYearWithheld = agent
    ? agent.withheld + agent.platform.tax
    : calcAssetTax(withheldAnnual, data.params, 0, true);
  const taxYear = taxYearSelf + taxYearWithheld;
  const taxAccruedSelf = year.totalTaxSelf;
  const taxAccruedWithheld = year.totalTaxWithheld;
  const taxAccrued = year.totalTaxWithLimit;
  // «Грязный» вариант (без лимита) — та же плоская ставка×доход методика,
  // что и в taxByInstrument, чтобы сумма списка сходилась с заголовком.
  // С 2027 года список учитывает лимит сам, отдельный «грязный» вид не нужен.
  const taxYearSelfGross = agent ? taxYearSelf : selfAnnual * rate;
  const taxYearGross = taxYearSelfGross + taxYearWithheld;
  const taxAccruedGross = year.totalTax;
  let topOrganization: AnalyticsSummary['topOrganization'];
  for (const oi of orgIncome.values()) {
    if (!topOrganization || oi.income > topOrganization.incomePerDay) {
      topOrganization = { name: oi.name, incomePerDay: oi.income };
    }
  }

  return {
    totalCapital,
    incomePerDay,
    incomePerMonth,
    incomePerYear,
    accrued,
    selfAccrued,
    selfAnnual,
    selfIncomePerDay,
    taxYear,
    taxAccrued,
    taxAccruedWithheld,
    taxAccruedSelf,
    taxYearWithheld,
    taxYearSelf,
    taxYearGross,
    taxYearSelfGross,
    taxAccruedGross,
    taxPaidTotal,
    taxPaidYear,
    netYear: incomePerYear - taxYear,
    avgRate,
    keyRate: data.params.keyRate,
    premiumToKeyRate: avgRate - data.params.keyRate,
    incomePerMillionYear: totalCapital > 0 ? (incomePerYear / totalCapital) * 1_000_000 : 0,
    topInstrument,
    topOrganization,
  };
}

export interface RateSpread {
  min: number;
  max: number;
}

/** Разброс текущих ставок по активным активам — самая высокая и самая низкая. */
export function rateSpread(data: AppData, now: Date = new Date()): RateSpread | null {
  const views = buildAssetViews(data, now);
  if (views.length === 0) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const v of views) {
    const r = v.derived.currentRate;
    if (r < min) min = r;
    if (r > max) max = r;
  }
  return { min, max };
}

/**
 * Средневзвешенный (по текущей стоимости) срок до планового окончания срочных
 * активов — насколько «заморожен» капитал прямо сейчас. Бессрочные инструменты
 * (вклады/накопительные без endDate — derived.daysRemaining === undefined) в
 * расчёт не входят: у них нет понятия «срок», а не «срок = 0».
 */
export function avgLockDuration(data: AppData, now: Date = new Date()): number | null {
  const views = buildAssetViews(data, now);
  let weightedDays = 0;
  let capital = 0;
  for (const v of views) {
    if (v.derived.daysRemaining === undefined || v.derived.daysRemaining <= 0) continue;
    const cap = convert(v.derived.currentValue, v.asset.currency, data);
    weightedDays += v.derived.daysRemaining * cap;
    capital += cap;
  }
  return capital > 0 ? weightedDays / capital : null;
}

/**
 * «Проценты на проценты» — сколько именно реинвестирование добавило сверх
 * простого %, только по активам с капитализацией. Считаем не приближённой
 * формулой, а честно через движок: пересчитываем тот же актив с
 * capitalization:'none' (остальное — ставка, пополнения, даты — то же самое)
 * и берём разницу currentValue. Без учёта «нашей базы» (тела вклада) —
 * ровно то, что попросили: эффект капитализации, не весь заработок.
 */
export function capitalizationBonus(data: AppData, now: Date = new Date()): number {
  const views = buildAssetViews(data, now);
  let bonus = 0;
  for (const v of views) {
    const mode = v.asset.capitalization ?? v.instrument.capitalization ?? 'none';
    if (mode !== 'capitalize') continue;
    const simpleDerived = calculate({ ...v.asset, capitalization: 'none' }, v.instrument, data.params, now, 0);
    bonus += convert(Math.max(0, v.derived.currentValue - simpleDerived.currentValue), v.asset.currency, data);
  }
  return bonus;
}

// ---------- Ликвидность ----------

export interface LiquidityFrozenItem {
  assetId: string;
  instrumentName: string;
  title?: string;
  orgName: string;
  typeId: string;
  color: string;
  logo?: string;
  customImageUri?: string;
  amount: number; // в валюте актива — номинал (тело без начисленного), не прогноз
  amountBase: number; // то же в основной валюте
  currency: CurrencyCode;
  unlockDate: string;
  daysRemaining: number;
  /** прогресс срока 0..1 — для мини-кольца в списке (тот же расчёт, что и в «Ближайших событиях») */
  termProgress: number;
}

export interface Liquidity {
  liquid: number; // доступно снять сейчас без потери % (основная валюта)
  frozen: number; // заморожено до срока (основная валюта)
  frozenItems: LiquidityFrozenItem[]; // отсортированы по ближайшей дате разморозки
}

/**
 * Бессрочные инструменты (накопительные счета) можно снять в любой момент
 * без потери процентов — «доступно сейчас». Срочные (вклады, облигации, ЦФА
 * до погашения) при досрочном закрытии обычно теряют процент банка/эмитента —
 * «заморожено», независимо от allowPartialWithdraw (то разрешает частичное
 * снятие суммы, но не гарантирует сохранение ставки — решили не усложнять).
 * Срочный актив, у которого срок уже прошёл (daysRemaining <= 0), — фактически
 * доступен, как и бессрочный.
 */
export function liquidity(data: AppData, now: Date = new Date()): Liquidity {
  const views = buildAssetViews(data, now);
  let liquid = 0;
  let frozen = 0;
  const frozenItems: LiquidityFrozenItem[] = [];
  for (const v of views) {
    const isFrozen = v.instrument.behavior === 'term' && (v.derived.daysRemaining ?? 0) > 0;
    if (isFrozen) {
      // Номинал (balanceNow — тело без начисленного), не currentValue и не
      // finalAmount: это виджет «сколько денег сейчас», без любых прогнозов.
      // У срочных процент почти всегда платится в конце срока, а не копится
      // ежедневно, поэтому «начисленное на сегодня» тут не деньги, а оценка
      // будущей выплаты — ей не место рядом с честной ликвидностью.
      const nominal = convert(v.derived.balanceNow, v.asset.currency, data);
      frozen += nominal;
      frozenItems.push({
        assetId: v.asset.id,
        instrumentName: v.instrument.name,
        title: v.asset.title,
        orgName: v.organization.name,
        typeId: v.instrument.typeId,
        color: v.organization.color,
        logo: v.organization.logo,
        customImageUri: v.organization.customImageUri,
        amount: v.derived.balanceNow,
        amountBase: nominal,
        currency: v.asset.currency,
        unlockDate: v.asset.endDate ?? now.toISOString().slice(0, 10),
        daysRemaining: v.derived.daysRemaining ?? 0,
        termProgress: v.derived.termProgress ?? 0,
      });
    } else {
      liquid += convert(v.derived.currentValue, v.asset.currency, data);
    }
  }
  frozenItems.sort((a, b) => a.daysRemaining - b.daysRemaining);
  return { liquid, frozen, frozenItems };
}

export interface Insight {
  icon: string;
  title: string;
  text: string;
}

// Родительный падеж множественного числа для «среди ваших ___» — typeLabel()
// даёт именительный («Вклады»), тут отдельно, под другой синтаксис.
const TYPE_LABEL_GENITIVE: Record<string, string> = {
  deposit: 'вкладов',
  savings: 'накопительных счетов',
  bond: 'облигаций',
  dfa: 'ЦФА',
};

/**
 * Лучшая площадка по ставке СРЕДИ СВОЕГО ЖЕ ТИПА инструмента (вклад
 * сравниваем с вкладом, не с облигацией — иначе сравнение нечестное).
 * Порог 10% разницы — иначе это шум, а не инсайт. null, если сравнивать
 * не с чем (меньше 2 площадок с этим типом) или разрыва нет.
 */
function bestOrgByType(data: AppData, views: AssetView[]): { typeId: string; orgName: string; deltaPct: number } | null {
  const byType = new Map<string, Map<string, { orgId: string; orgName: string; capital: number; weightedRate: number }>>();
  for (const v of views) {
    const cap = convert(v.derived.currentValue, v.asset.currency, data);
    if (cap <= 0) continue;
    const typeId = v.instrument.typeId;
    const orgMap = byType.get(typeId) ?? new Map();
    const agg = orgMap.get(v.organization.id) ?? { orgId: v.organization.id, orgName: v.organization.name, capital: 0, weightedRate: 0 };
    agg.capital += cap;
    agg.weightedRate += v.derived.currentRate * cap;
    orgMap.set(v.organization.id, agg);
    byType.set(typeId, orgMap);
  }

  let best: { typeId: string; orgName: string; deltaPct: number } | null = null;
  for (const [typeId, orgMap] of byType) {
    const orgs = [...orgMap.values()].filter((o) => o.capital > 0).map((o) => ({ ...o, avgRate: o.weightedRate / o.capital }));
    if (orgs.length < 2) continue;
    const top = orgs.reduce((a, b) => (b.avgRate > a.avgRate ? b : a));
    const rest = orgs.filter((o) => o.orgId !== top.orgId);
    const restCapital = rest.reduce((sum, o) => sum + o.capital, 0);
    if (restCapital <= 0) continue;
    const restAvgRate = rest.reduce((sum, o) => sum + o.avgRate * o.capital, 0) / restCapital;
    if (restAvgRate <= 0) continue;
    const deltaPct = ((top.avgRate - restAvgRate) / restAvgRate) * 100;
    if (deltaPct < 10) continue;
    if (!best || deltaPct > best.deltaPct) best = { typeId, orgName: top.orgName, deltaPct };
  }
  return best;
}

/** 2-3 базовых детерминированных инсайта (решение #10). Возвращает по приоритету. */
export function insights(data: AppData, now: Date = new Date()): Insight[] {
  const views = buildAssetViews(data, now);
  const out: Insight[] = [];

  // 1. ближайшее окончание срочного
  const ending = views
    .filter((v) => v.derived.daysRemaining !== undefined)
    .sort((a, b) => (a.derived.daysRemaining ?? 0) - (b.derived.daysRemaining ?? 0))[0];
  if (ending && (ending.derived.daysRemaining ?? 0) <= 14) {
    out.push({
      icon: 'event-available',
      title: (ending.derived.daysRemaining ?? 0) > 0 ? 'Скоро освободятся деньги' : 'Деньги можно забрать',
      text: `${(ending.derived.daysRemaining ?? 0) > 0 ? `Через ${ending.derived.daysRemaining} ${pluralDays(ending.derived.daysRemaining ?? 0)} заканчивается «${ending.instrument.name}». Освободится` : `Срок «${ending.instrument.name}» закончился. Можно забрать`} ${Math.round(ending.asset.amount).toLocaleString('ru-RU')} ${ending.asset.currency === 'RUB' ? '₽' : ending.asset.currency}.`,
    });
  }

  // 2. лучшая площадка по ставке (в рамках своего типа инструмента)
  const orgBest = bestOrgByType(data, views);
  if (orgBest) {
    out.push({
      icon: 'emoji-events',
      title: `${orgBest.orgName} приносит на ${Math.round(orgBest.deltaPct)}% больше`,
      text: `Если сравнить со средней ставкой остальных ваших ${TYPE_LABEL_GENITIVE[orgBest.typeId] ?? 'активов'}.`,
    });
  }

  // 3. средняя ставка vs ключевая
  const s = analyticsSummary(data, now);
  if (views.length > 0) {
    if (s.premiumToKeyRate >= 0) {
      out.push({
        icon: 'trending-up',
        title: 'Портфель обгоняет ключевую',
        text: `Средняя ставка ${s.avgRate.toFixed(1).replace('.', ',')}% — это на ${s.premiumToKeyRate.toFixed(1).replace('.', ',')} п. п. выше ключевой ставки ЦБ.`,
      });
    } else {
      out.push({
        icon: 'trending-down',
        title: 'Доходность ниже ключевой',
        text: `Средняя ставка портфеля ниже ключевой на ${Math.abs(s.premiumToKeyRate).toFixed(1).replace('.', ',')} п. п. Возможно, стоит пересмотреть инструменты.`,
      });
    }
  }

  // 4. свободный капитал простаивает — только если в ленте свободных денег
  // реально лежит заметная доля (от 10% от общего капитала), иначе шум.
  const free = freeCapitalBalance(data);
  if (free > 0) {
    const orgTotal = distributionByOrg(data, now).total;
    const grand = orgTotal + free;
    if (grand > 0 && free / grand >= 0.1) {
      out.push({
        icon: 'savings',
        title: 'Есть свободные деньги',
        text: `${Math.round(free).toLocaleString('ru-RU')} ${CURRENCY_SYMBOL[data.settings.defaultCurrency]} ещё не работают. Их можно разместить и получать доход.`,
      });
    }
  }

  // 5. концентрация в одной площадке — риск, что всё в одном месте. Только
  // если площадок хотя бы 2 (иначе «риск» — это просто факт, что у вас один
  // банк, не инсайт) и на лидера приходится больше 60%.
  const orgDist = distributionByOrg(data, now);
  if (orgDist.groups.length >= 2 && orgDist.total > 0) {
    const top = orgDist.groups[0]; // groups уже отсортированы по капиталу (см. distribution())
    const topShare = top.capital / orgDist.total;
    if (topShare >= 0.6) {
      out.push({
        icon: 'warning',
        title: 'Капитал сосредоточен в одном месте',
        text: `В «${top.label}» лежит ${Math.round(topShare * 100)}% капитала. Если с площадкой что-то случится, пострадает большая его часть.`,
      });
    }
  }

  return out;
}

// ---------- Календарь ----------

export interface CalendarEvent {
  date: string; // YYYY-MM-DD
  assetId: string;
  instrumentName: string;
  title?: string;
  typeId: string;
  color: string; // цвет организации
  amount: number; // освободится в валюте актива (итоговая = тело + чистыми)
  amountBase: number; // то же в основной валюте приложения (для итогов)
  daysRemaining: number;
  currency: CurrencyCode;
}

/** Сколько придёт в конце срока — то же число, что «придёт» на карточке актива. */
function maturityAmount(view: AssetView, data: AppData, now: Date = new Date()): number {
  // Календарю нужна только сумма на конец срока, без расчёта досрочного закрытия.
  return termOutcome(view, data, now)?.atMaturity ?? view.asset.amount;
}

/** События, влияющие на капитал. MVP: окончание срочных (вклады, ЦФА). */
const eventsCache = new WeakMap<AssetView[], CalendarEvent[]>();

export function calendarEvents(data: AppData, now: Date = new Date()): CalendarEvent[] {
  return calendarTerms(data, now).map(e => ({ ...e }));
}

// Дату и порядок событий знаем без расчёта суммы. На главной нужны
// только сегодняшние выплаты и одна следующая, в календаре — весь список.
function calendarTerms(data: AppData, now: Date): CalendarEvent[] {
  const views = buildAssetViews(data, now);
  // buildAssetViews уже разделяет версии портфеля и календарные дни.
  const cached = eventsCache.get(views);
  if (cached) return cached;
  const out: CalendarEvent[] = [];
  for (const v of views) {
    if (v.instrument.behavior !== 'term' || !v.asset.endDate) continue;
    let amount: number | undefined;
    out.push({
      date: v.asset.endDate.slice(0, 10),
      assetId: v.asset.id,
      instrumentName: v.instrument.name,
      title: v.asset.title,
      typeId: v.instrument.typeId,
      color: v.organization.color,
      get amount() { return amount ??= maturityAmount(v, data, now); },
      get amountBase() { return convert(this.amount, v.asset.currency, data); },
      daysRemaining: v.derived.daysRemaining ?? 0,
      currency: v.asset.currency,
    });
  }
  out.sort((a, b) => a.date.localeCompare(b.date));
  eventsCache.set(views, out);
  return out;
}

export interface PayoutEvent {
  date: string; // YYYY-MM-DD
  assetId: string;
  instrumentName: string;
  title?: string;
  typeId: string;
  color: string; // цвет организации
  amount: number; // оценка начисления за период, в валюте актива
  amountBase: number; // то же в основной валюте
  currency: CurrencyCode;
}

const PAYOUT_STEP_MONTHS: Partial<Record<string, number>> = {
  monthly: 1,
  quarterly: 3,
  semiannual: 6,
  annual: 12,
};

function isoDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * Плановые даты начисления процентов (не окончание срока) — для активов с явным
 * payoutPeriod (monthly/quarterly/semiannual/annual). 'daily' не считаем — слишком
 * часто для месячной сетки; 'end'/undefined — это уже calendarEvents() (срок).
 * Работает и для срочных вкладов с промежуточными выплатами, и для бессрочных счетов.
 */
export function payoutEventsForMonth(data: AppData, year: number, month: number, now: Date = new Date()): PayoutEvent[] {
  const views = buildAssetViews(data, now);
  const monthStart = new Date(year, month, 1);
  const monthEnd = new Date(year, month + 1, 0);
  const out: PayoutEvent[] = [];

  for (const v of views) {
    // Капитализирующиеся активы считает monthlyIncomeForecast() — там реальный
    // движок calculate() честно даёт «скачок» дохода на дату начисления,
    // а не оценку по формуле простого процента, как здесь.
    const mode = v.asset.capitalization ?? v.instrument.capitalization ?? 'none';
    if (mode === 'capitalize') continue;

    const payout = v.asset.payoutPeriod ?? v.instrument.payoutPeriod;
    const step = payout ? PAYOUT_STEP_MONTHS[payout] : undefined;
    if (!step) continue;

    const open = parseLocal(v.asset.openDate);
    const hardEnd = v.asset.endDate ? parseLocal(v.asset.endDate) : null;
    // Даты начислений этого месяца плюс ПРЕДЫДУЩАЯ граница: сумма выплаты —
    // это доход, набежавший между двумя соседними начислениями.
    //
    // Раньше тут стояла формула «сумма на открытии × ставка на открытии / число
    // периодов». Она не знала ни про пополнения и снятия, ни про смену ставки,
    // ни про фактическое число дней в периоде: у счёта, с которого сняли
    // половину, выплата так и показывалась от первоначальной суммы. Движок
    // знает всё это сам, а accrualSeries даёт выборку сразу во всех датах за
    // один проход — звать calculate в цикле по датам нельзя (см. CLAUDE.md).
    // Границы берём у движка — он же считает по ним выплаты. Две независимые
    // реализации графика выплат рано или поздно разъезжаются, и тогда сумма
    // считается между одними датами, а показывается на других.
    const all = payoutBoundaryDates(v.asset, v.instrument, isoDate(monthEnd));
    const fromIso = isoDate(monthStart);
    const toIso = isoDate(monthEnd);
    const hardEndIso = hardEnd ? isoDate(hardEnd) : undefined;
    const occs = all.filter((d) => d >= fromIso && d <= toIso && (!hardEndIso || d <= hardEndIso));
    if (occs.length === 0) continue;

    const firstAt = all.indexOf(occs[0]);
    const prevIso = firstAt > 0 ? all[firstAt - 1] : v.asset.openDate;
    const pts = accrualSeries(v.asset, v.instrument, [prevIso, ...occs], capPlan(data, v.asset, year, now));
    occs.forEach((date, i) => {
      const amount = Math.max(0, pts[i + 1].accrued - pts[i].accrued);
      out.push({
        date,
        assetId: v.asset.id,
        instrumentName: v.instrument.name,
        title: v.asset.title,
        typeId: v.instrument.typeId,
        color: v.organization.color,
        amount,
        amountBase: convert(amount, v.asset.currency, data),
        currency: v.asset.currency,
      });
    });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

export interface PayoutDetails {
  assetId: string;
  /** Дата начисления (она же дата решения). */
  date: string;
  /** Начало периода — предыдущее начисление либо открытие актива. */
  periodStart: string;
  /** Доход за период — то, что реально выплачивается. */
  amount: number;
  /** До 2027 года — плоской ставкой, справочно: банк его не удерживает. С 2027 —
   *  сколько банк удержит с этой выплаты (см. payoutTax). */
  tax: number;
  /** Чистыми — сколько из выплаты в итоге останется. */
  net: number;
  currency: CurrencyCode;
  /** Уже принятое решение, если есть. */
  record?: PayoutRecord;
  /** Решение можно менять, пока деньги не ушли в кошелёк. */
  locked: boolean;
}

/**
 * Разбор одной выплаты процентов: сколько набежало за период, сколько из этого
 * налог и что с ней уже решили. Сумма считается движком между соседними
 * начислениями — той же методикой, что в payoutEventsForMonth.
 */
export function payoutDetails(data: AppData, assetId: string, date: string): PayoutDetails | null {
  const v = buildAssetViews(data).find((x) => x.asset.id === assetId);
  if (!v) return null;
  const all = payoutBoundaryDates(v.asset, v.instrument, date);
  const at = all.indexOf(date);
  if (at < 0) return null;
  const periodStart = at > 0 ? all[at - 1] : v.asset.openDate;

  const [a0, a1] = accrualSeries(v.asset, v.instrument, [periodStart, date], capPlan(data, v.asset, Number(date.slice(0, 4))));
  const amount = Math.max(0, a1.accrued - a0.accrued);
  const record = (v.asset.payouts ?? []).find((p) => p.date === date);
  const paid = record?.amount ?? amount;
  const tax = record?.withheld ?? (record?.action === 'wallet' ? 0 :
    !isAgentYear(Number(date.slice(0, 4))) && !v.asset.taxWithheldByBank ? 0 :
    payoutTax(data, v.asset, v.instrument, date, paid));
  return {
    assetId,
    date,
    periodStart,
    amount: paid,
    tax,
    net: paid - tax,
    currency: v.asset.currency,
    record,
    locked: record?.action === 'wallet' && record.withheld === undefined,
  };
}

export interface AssetOutcome {
  /** Своих денег в активе: стоимость без начисленного (то же, что в строке списка). */
  invested: number;
  /** Заработано к дате расчёта — у закрытого это дата закрытия, а не сегодня. */
  earned: number;
  /** Налог с заработанного — ПЛОСКИЙ (ставка × доход), как на всех карточках актива. */
  tax: number;
  /** Реально удержано при снятиях (факт, а не оценка). */
  taxPaid: number;
  /** Налог удерживает площадка — тогда он вычитается из того, что приходит. */
  withheld: boolean;
  /** Сколько приходит на счёт при закрытии на дату расчёта. */
  payout: number;
  /** Дней жизни: от открытия до закрытия, у активного — до сегодня. */
  days: number;
  /** Только у срочных: доход за весь срок… */
  termIncome?: number;
  /** …и налог с него… */
  termTax?: number;
  /** …и сумма, которая придёт в последний день: тело и последняя выплата. */
  atMaturity?: number;
}

/**
 * Деньги по одному активу — ОДНИМ расчётом для всех экранов.
 *
 * Раньше их считали трижды и по-разному: деталка пересчитывала на дату
 * закрытия с плоским налогом, архив брал доход и налог из снимка на момент
 * закрытия (налог — с лимитом), а диалог закрытия — ещё раз, тоже с лимитом.
 * Итог: закрытый вклад на 48 048 ₽ дохода в архиве показывал «+0 ₽, налог 0»,
 * а в деталке — «48 048 ₽, налог 6 246».
 *
 * Налог плоский, а не с лимитом, по той же причине, что и везде на карточке:
 * лимит один на все активы за год, и любая его дележка между карточками —
 * артефакт порядка, а не свойство актива.
 *
 * «Приходит на счёт» — ДО налога, если его платит сам человек: банк по вкладу
 * налог не удерживает, он придёт уведомлением отдельно. Если удерживает
 * площадка — за вычетом ещё не удержанного.
 *
 * `view.derived` должен быть посчитан на нужную дату: для закрытого это
 * делает findAssetView (на дату закрытия).
 */
export function assetOutcome(view: AssetView, data: AppData, asOf: string, now: Date = new Date()): AssetOutcome {
  const { asset, instrument, derived } = view;
  const earned = derived.earnedSoFar ?? derived.accrued;
  const taxPaid = (asset.balanceAdjustments ?? []).reduce((sum, a) => sum + (a.taxWithheld ?? 0), 0);
  const asOfYear = parseInt(asOf.slice(0, 4), 10);
  const { tax, platform } = lifeTax(view, data, earned, asOfYear, now);
  const withheld = isPlatformTaxed(asset, instrument, asOfYear);
  const owedNow = Math.max(0, platform - taxPaid);
  const closingValue = closingCalculator(view, data, now);

  const outcome: AssetOutcome = {
    invested: derived.invested,
    earned,
    tax,
    taxPaid,
    withheld,
    payout: asset.status !== 'active' && asset.closedPayout !== undefined
      ? asset.closedPayout
      : !isAgentYear(asOfYear) && asset.status !== 'active'
        ? Math.max(0, derived.currentValue - (withheld ? owedNow : 0))
      : asset.endDate && asOf >= asset.endDate
        ? derived.currentValue : closingValue(asOf, derived.currentValue, owedNow),
    days: Math.max(0, diffDays(asset.openDate, asOf)),
  };

  if (asset.endDate && derived.incomeTotalTerm !== undefined) {
    const result = termOutcome(view, data, now)!;
    outcome.termIncome = derived.incomeTotalTerm;
    outcome.termTax = result.tax;
    outcome.atMaturity = result.atMaturity;
    if (isAgentYear(asOfYear) && asOf >= asset.endDate && (asset.status === 'active' || asset.closedPayout === undefined)) {
      outcome.payout = outcome.atMaturity;
    }
  }
  return outcome;
}

function closingCalculator({ asset, instrument }: AssetView, data: AppData, now: Date) {
  const capitalized = (asset.capitalization ?? instrument.capitalization) === 'capitalize';
  const closingValue = (day: string, value: number, platformDue: number) => {
    const year = Number(day.slice(0, 4));
    if (capitalized && isAgentYear(year) && day === asset.endDate) return value;
    const term = instrument.behavior === 'term';
    const sent = term ? paidOutBeforeEnd({ ...asset, endDate: day }, instrument) : 0;
    if (isPlatformTaxed(asset, instrument, year)) return value - sent - platformDue;
    if (!isAgentYear(year)) return value - sent;
    const [before, after] = paidIncomeSeries(asset, instrument, [day, addDays(day, 1)], day);
    const gross = Math.max(0, after - before);
    const settled = (!term || capitalized) && payoutBoundaryDates(asset, instrument, day).includes(day);
    const adjusted = data.assets.map(a => a.id === asset.id ? { ...asset, closedDate: day, status: 'closed' as const } : a);
    const held = settled ? 0 : payoutTax({ ...data, assets: adjusted }, asset, instrument, day, gross, now);
    return Math.max(0, value - sent - held);
  };
  return closingValue;
}

function termOutcome(view: AssetView, data: AppData, now: Date) {
  const { asset, instrument, derived } = view;
  if (!asset.endDate || derived.incomeTotalTerm === undefined) return undefined;
  const taxPaid = (asset.balanceAdjustments ?? []).reduce((sum, a) => sum + (a.taxWithheld ?? 0), 0);
  const closingValue = closingCalculator(view, data, now);
  const endYear = parseInt(asset.endDate.slice(0, 4), 10);
  const term = lifeTax(view, data, derived.incomeTotalTerm, endYear, now, true);
  // Выплаченное раньше уже ушло на карту: в последний день придёт тело и
  // последняя выплата. Площадка удержит налог тоже только с неё.
  const sent = paidOutBeforeEnd(asset, instrument);
  const lastTax = sent > 0
    ? term.platform * Math.max(0, 1 - sent / derived.incomeTotalTerm)
    : Math.max(0, term.platform - taxPaid);
  const atMaturity = closingValue(asset.endDate, derived.maturityValue ?? asset.amount + derived.incomeTotalTerm, lastTax);
  return { tax: term.tax, atMaturity };
}

/**
 * Налог с дохода актива по конец года `toYear`, в валюте актива. Выплаченное до
 * 2027 года — плоско по ставке настроек, как раньше. Дальше по годам выплат: у
 * банка доля актива в налоге года (taxYear), у площадки — 13% со всего.
 * `platform` — та часть налога, которую удерживает площадка.
 */
function lifeTax(
  { asset, instrument }: AssetView,
  data: AppData,
  income: number,
  toYear: number,
  now: Date,
  /** Весь срок, а не «на сегодня»: у текущего года берём прогноз до конца. */
  wholeTerm = false,
): { tax: number; platform: number } {
  const oldRate = data.params.taxRate / 100;
  if (!isAgentYear(toYear)) {
    const tax = Math.max(0, income) * oldRate;
    return { tax, platform: asset.taxWithheldByBank ? tax : 0 };
  }
  const closed = assetClosedDate(data, asset);
  const [paidOld] = paidIncomeSeries(asset, instrument, [`${AGENT_REGIME_FROM}-01-01`], closed);
  const before = Math.min(Math.max(0, income), paidOld) * oldRate;
  if (isPlatformTaxed(asset, instrument, toYear)) {
    const after = (Math.max(0, income - paidOld) * FLAT_RATE) / 100;
    let additional = 0;
    for (let y = AGENT_REGIME_FROM; y <= toYear; y++) {
      const ty = taxYearOf(data, y, now);
      additional += (wholeTerm || closed ? ty.full : ty.fact).byAsset.get(asset.id)?.toPay ?? 0;
    }
    return { tax: before + after + additional * crossRate(data, data.settings.defaultCurrency, asset.currency),
      platform: (asset.taxWithheldByBank ? before : 0) + after };
  }
  let after = 0;
  for (let y = AGENT_REGIME_FROM; y <= toYear; y++) {
    const ty = taxYearOf(data, y, now);
    const row = (wholeTerm || closed ? ty.full : ty.fact).byAsset.get(asset.id);
    if (row) after += row.withheld + row.toPay;
  }
  return { tax: before + after * crossRate(data, data.settings.defaultCurrency, asset.currency), platform: 0 };
}

export interface IdleCapital {
  /** Деньги во вкладах с вышедшим сроком, в основной валюте. */
  total: number;
  /** Сколько таких активов. */
  count: number;
  /** Сколько эти деньги приносили бы в день по ставке, под которую реально
   *  работает остальной портфель. Это и есть цена бездействия. */
  lostPerDay: number;
  /** Ставка, по которой считаем упущенное, % годовых. */
  atRate: number;
  /** Самый давний простой в днях. */
  longestDays: number;
  /** Актив, который простаивает дольше всех — туда и ведёт тап: решение
   *  («продлить / в архив / закрыть») принимается в его карточке. */
  longestAssetId?: string;
}

/**
 * Простаивающие деньги — те, что лежат без ставки НЕ ПО ЖЕЛАНИЮ человека:
 * вклад кончился, банк платить перестал, а решение так и не принято.
 *
 * Кошелёк (лента свободных денег) сюда НЕ входит, хотя ставки на нём тоже нет.
 * Это осознанная копилка: человек сам положил туда деньги и сам знает зачем,
 * подгонять его по ней — навязчивость, а не помощь. Простой — только про
 * забытое.
 *
 * Смысл блока не в сумме, а в цене бездействия, поэтому считаем и упущенный
 * доход — по ставке, под которую работает ОСТАЛЬНОЙ портфель, а не по
 * ключевой: сравнивать надо с тем, что человек реально умеет получать. Если
 * не работает вообще ничего, берём ключевую — иначе цена простоя обнулилась
 * бы ровно там, где она максимальна.
 */
export function idleCapital(data: AppData, now: Date = new Date()): IdleCapital {
  const views = buildAssetViews(data, now);
  const today = isoDate(now);

  let total = 0;
  let count = 0;
  let longestDays = 0;
  let longestAssetId: string | undefined;
  let earningCapital = 0;
  let earningWeightedRate = 0;

  for (const v of views) {
    const cap = convert(v.derived.currentValue, v.asset.currency, data);
    const isMatured = v.instrument.behavior === 'term' && !!v.asset.endDate && v.asset.endDate <= today;
    if (isMatured) {
      total += cap;
      count++;
      const idleDays = diffDays(parseLocal(v.asset.endDate as string), now);
      if (idleDays >= longestDays) {
        longestDays = idleDays;
        longestAssetId = v.asset.id;
      }
      continue;
    }
    if (v.derived.incomePerDay > 0) {
      // Взвешиваем НОМИНАЛЬНУЮ ставку, а не «доход / текущая стоимость»:
      // накопленные проценты раздувают знаменатель и занижают её, а
      // простаивающие деньги разместят именно под номинальную.
      earningCapital += cap;
      earningWeightedRate += v.derived.currentRate * cap;
    }
  }

  const atRate = earningCapital > 0 ? earningWeightedRate / earningCapital : data.params.keyRate;

  return {
    total,
    count,
    lostPerDay: (total * (atRate / 100)) / daysInYear(now),
    atRate,
    longestDays,
    longestAssetId,
  };
}

export interface NearestEvent {
  /** `overdue` — срок УЖЕ вышел, а актив не закрыт: деньги лежат без ставки,
   *  и это единственное состояние, где промедление стоит денег.
   *  `maturity` — срок кончается, деньги освободятся и потребуют решения.
   *  `payout` — плановое начисление процентов, делать ничего не нужно. */
  kind: 'overdue' | 'maturity' | 'payout';
  date: string; // YYYY-MM-DD
  assetId: string;
  /** Пользовательское название актива, если задано, иначе имя инструмента. */
  name: string;
  /** Для maturity — сколько освободится, для payout — размер начисления. */
  amount: number;
  currency: CurrencyCode;
  /** Дней до события. Для `overdue` ОТРИЦАТЕЛЬНОЕ — столько дней назад срок вышел. */
  daysRemaining: number;
  /** 0..1 — сколько уже прошло: срока для maturity, периода начисления для
   *  payout. Для кольца обратного отсчёта на главной; у `overdue` всегда 1. */
  progress: number;
}

/**
 * Ближайшее событие по портфелю — окончание срока ИЛИ плановая выплата, что
 * раньше. Одних окончаний мало: у бессрочного портфеля (накопительные счета)
 * их не бывает вовсе, и строка на главной оставалась пустой навсегда, хотя
 * начисление процентов — вполне себе событие. Разница в том, что за выплатой
 * не следует обязательного действия, и `kind` позволяет сказать это подписью.
 *
 * Выплаты смотрим на два месяца вперёд: одного мало — 31-го числа ближайшая
 * ежемесячная выплата уже в следующем месяце.
 *
 * Просроченное перебивает всё остальное, даже если завтра выплата: пока вклад
 * с вышедшим сроком не закрыт, деньги лежат под 0%, и никакое будущее событие
 * не важнее этого. Из нескольких просроченных берём самый давний.
 */
/**
 * ВСЕ события на сегодня, а не только ближайшее.
 *
 * Отдельная функция, потому что nearestEvent по смыслу возвращает одно: это
 * «что ближе всего впереди». А в день события их может быть несколько — у
 * человека обычно не один счёт, и платят по ним первого числа все сразу.
 * Герой главной показывает сумму по всем, иначе второй доход просто не виден
 * нигде.
 */
export function eventsToday(data: AppData, now: Date = new Date()): (NearestEvent & { amountBase: number })[] {
  const today = isoDate(now);
  const viewById = new Map(buildAssetViews(data, now).map((v) => [v.asset.id, v]));
  const out: (NearestEvent & { amountBase: number })[] = [];

  for (const e of calendarTerms(data, now)) {
    if (e.date !== today) continue;
    out.push({
      kind: 'maturity',
      date: e.date,
      assetId: e.assetId,
      name: e.title || e.instrumentName,
      amount: e.amount,
      amountBase: convert(e.amount, e.currency, data),
      currency: e.currency,
      daysRemaining: 0,
      progress: 1,
    });
  }

  for (const e of payoutEventsForMonth(data, now.getFullYear(), now.getMonth(), now)) {
    if (e.date !== today) continue;
    const v = viewById.get(e.assetId);
    out.push({
      kind: 'payout',
      date: e.date,
      assetId: e.assetId,
      name: e.title || e.instrumentName,
      amount: e.amount,
      amountBase: e.amountBase,
      currency: e.currency,
      daysRemaining: 0,
      progress: 1,
      // Окончание срока важнее выплаты: оно требует решения, а выплата — нет.
      ...(v ? {} : {}),
    });
  }

  // Срочное вперёд: если в один день и выплата, и конец срока, главным должен
  // стать тот, который требует действия.
  return out.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'maturity' ? -1 : 1));
}

export function nearestEvent(data: AppData, now: Date = new Date()): NearestEvent | null {
  return upcomingEvents(data, now, 1)[0] ?? null;
}

/**
 * Несколько ближайших событий — для блока «Дальше» на главной. Порядок тот же,
 * что у nearestEvent: сначала ВСЕ просрочки (самая давняя первой — она дороже
 * всего стоит), затем будущие окончания и выплаты по дате. При равной дате
 * окончание идёт раньше выплаты: за ним следует решение, за выплатой — нет.
 */
export function upcomingEvents(data: AppData, now: Date = new Date(), limit = 3): NearestEvent[] {
  return rankedEvents(data, now, limit).map(e => ({ ...e }));
}

export function nextFocusEvent(data: AppData, hideToday: boolean, now = new Date()): NearestEvent | null {
  const event = rankedEvents(data, now, 20).find(e => !hideToday || e.kind === 'overdue' || e.daysRemaining !== 0);
  return event ? { ...event } : null;
}

function rankedEvents(data: AppData, now: Date, limit: number): NearestEvent[] {
  const today = isoDate(now);
  const viewById = new Map(buildAssetViews(data, now).map((v) => [v.asset.id, v]));

  /** Доля пройденного: от начала отсчёта до даты события. */
  const elapsed = (from: Date | null, to: string): number => {
    if (!from) return 0;
    const total = diffDays(from, parseLocal(to));
    if (total <= 0) return 1;
    return Math.min(1, Math.max(0, diffDays(from, now) / total));
  };

  /** Начало текущего периода начисления — предыдущая плановая выплата. */
  const payoutStart = (assetId: string, date: string): Date | null => {
    const v = viewById.get(assetId);
    if (!v) return null;
    const all = payoutBoundaryDates(v.asset, v.instrument, date);
    const at = all.indexOf(date);
    if (at < 0) return null;
    return parseLocal(at > 0 ? all[at - 1] : v.asset.openDate);
  };
  const future: NearestEvent[] = [];
  const take = (e: NearestEvent) => {
    if (e.date < today) return;
    future.push(e);
  };

  // Просроченные — отдельным проходом и с приоритетом: обычный `take`
  // отбрасывает всё, что раньше сегодня, а тут прошедшая дата и есть суть.
  const overdue: NearestEvent[] = [];
  for (const e of calendarTerms(data, now)) {
    if (e.date >= today) continue;
    const candidate: NearestEvent = {
      kind: 'overdue',
      date: e.date,
      assetId: e.assetId,
      name: e.title || e.instrumentName,
      get amount() { return e.amount; },
      currency: e.currency,
      daysRemaining: -diffDays(parseLocal(e.date), now),
      progress: 1,
    };
    overdue.push(candidate);
  }

  for (const e of calendarTerms(data, now)) {
    take({
      kind: 'maturity',
      date: e.date,
      assetId: e.assetId,
      name: e.title || e.instrumentName,
      get amount() { return e.amount; },
      currency: e.currency,
      daysRemaining: e.daysRemaining,
      progress: elapsed(
        viewById.get(e.assetId) ? parseLocal(viewById.get(e.assetId)!.asset.openDate) : null,
        e.date,
      ),
    });
  }

  for (let k = 0; k < 2; k++) {
    const m = new Date(now.getFullYear(), now.getMonth() + k, 1);
    for (const e of payoutEventsForMonth(data, m.getFullYear(), m.getMonth(), now)) {
      take({
        kind: 'payout',
        date: e.date,
        assetId: e.assetId,
        name: e.title || e.instrumentName,
        amount: e.amount,
        currency: e.currency,
        daysRemaining: Math.max(0, diffDays(now, parseLocal(e.date))),
        progress: elapsed(payoutStart(e.assetId, e.date), e.date),
      });
    }
  }
  // sort стабилен: при равной дате окончание (добавлено раньше) идёт перед выплатой.
  overdue.sort((a, b) => a.date.localeCompare(b.date));
  future.sort((a, b) => a.date.localeCompare(b.date));
  return [...overdue, ...future].slice(0, limit);
}

export interface ForecastDayChange {
  assetId: string;
  instrumentName: string;
  title?: string;
  typeId: string;
  color: string;
  currency: CurrencyCode;
  kind: 'end' | 'capStep';
  /** для 'end' — итоговая сумма к выплате; для 'capStep' — новый доход в день после скачка */
  amount: number;
  amountBase: number;
}

export interface ForecastDay {
  date: string; // YYYY-MM-DD
  /** прогнозный доход портфеля в этот день (сумма incomePerDay всех валидных на дату активов) */
  total: number;
  /** почему день «особенный»: погашение вклада или скачок капитализации */
  changes: ForecastDayChange[];
}

/**
 * Прогноз, не факт: для каждого дня месяца прогоняем движок calculate() по каждому
 * активу на ЭТУ дату (не только «сейчас») — он уже честно учитывает капитализацию
 * (currentBalance() внутри), просто раньше вызывался только для today. Отсюда и
 * дневная сумма реально скачет у капитализирующихся счетов, а не растёт гладко.
 * changes — дни, где есть на что посмотреть: актив погашается или капитализация
 * даёт скачок дневного дохода конкретного счёта.
 *
 * Закрытые активы участвуют до дня закрытия: иначе прошлые месяцы худели с каждым
 * закрытым счётом и расходились с историей. «Освободится» у них не показываем —
 * деньги уже забрали.
 */
export function monthlyIncomeForecast(data: AppData, year: number, month: number): ForecastDay[] {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const orgById = new Map(data.organizations.map((o) => [o.id, o]));
  const { items } = buildHistoryItems(data, new Date());

  const prevIncome = new Map<string, number>(); // incomePerDay актива на предыдущий валидный день
  const out: ForecastDay[] = [];

  // Дни месяца считаем по каждому активу одним проходом (см. accrualSeries):
  // calculate на каждый день месяца — тот же квадрат, что был в целях.
  const monthDays: Date[] = [];
  for (let d = 1; d <= daysInMonth; d++) monthDays.push(new Date(year, month, d));
  const series = items.map(({ asset, instrument, openDate, closedAt }) => {
    if (openDate > monthDays[daysInMonth - 1] || (closedAt && closedAt <= monthDays[0]) ||
        (asset.endDate && parseLocal(asset.endDate) < monthDays[0])) return [];
    return accrualSeries(asset, instrument, monthDays, capPlan(data, asset, year));
  });

  for (let d = 1; d <= daysInMonth; d++) {
    const day = monthDays[d - 1];
    let total = 0;
    const changes: ForecastDayChange[] = [];

    for (const [k, { asset, instrument, openDate: open, closedAt }] of items.entries()) {
      const end = asset.endDate ? parseLocal(asset.endDate) : null;
      const validToday = open <= day && (!end || day <= end) && (!closedAt || day < closedAt);
      if (!validToday) {
        prevIncome.delete(asset.id);
        continue;
      }

      // Сумма к выплате нужна ровно один раз — в день окончания срока; ради него
      // одного гонять полный calculate на каждый день месяца незачем.
      const incomePerDay = series[k][d - 1].incomePerDay;
      total += convert(incomePerDay, asset.currency, data);

      const org = orgById.get(instrument.organizationId);
      const color = org?.color ?? tokens.accent.base;
      const isEndDay = !closedAt && end !== null && day.getTime() === end.getTime();
      const prev = prevIncome.get(asset.id);
      const capStepped = prev !== undefined && Math.abs(incomePerDay - prev) > 1e-9;

      if (isEndDay) {
        const amount = org
          ? maturityAmount({ asset, instrument, organization: org, derived: calculate(asset, instrument, data.params, day) }, data)
          : asset.amount;
        changes.push({
          assetId: asset.id, instrumentName: instrument.name, title: asset.title,
          typeId: instrument.typeId, color, currency: asset.currency, kind: 'end',
          amount, amountBase: convert(amount, asset.currency, data),
        });
      } else if (capStepped) {
        changes.push({
          assetId: asset.id, instrumentName: instrument.name, title: asset.title,
          typeId: instrument.typeId, color, currency: asset.currency, kind: 'capStep',
          amount: incomePerDay, amountBase: convert(incomePerDay, asset.currency, data),
        });
      }

      prevIncome.set(asset.id, incomePerDay);
    }

    out.push({ date: isoDate(day), total, changes });
  }
  return out;
}

/**
 * Примерный налог за месяц (не факт, тот же дух, что и monthlyIncomeForecast).
 *
 * Считается по доходу ИМЕННО этого месяца, а не долей от налога за весь срок:
 * раньше внутри шёл `calculate` на каждый день, а у него в срочной ветке налог
 * берётся от `incomeTotalTerm` (весь срок). Доля месяца от трёхлетнего налога
 * завышала месячную оценку в разы — чем длиннее вклад, тем сильнее.
 *
 * Доход месяца — одним проходом accrualSeries по границам месяца (тот же приём, что
 * в monthlyIncomeHistory): дельта accrued между 1-м и 1-м следующего — ровно то,
 * что попадёт в годовой расчёт. Лимит применяется к накопленному С НАЧАЛА ГОДА
 * самостоятельному доходу, а не «с нуля» на каждый месяц — иначе льгота
 * применялась бы 12 раз за год.
 */
export function monthlyTaxForecast(data: AppData, year: number, month: number): number {
  if (isAgentYear(year)) {
    // Прирост налога года за месяц: и удержанного банками, и будущей доплаты.
    const [before, after] = taxCurve(data, year, [new Date(year, month, 1), new Date(year, month + 1, 1)]);
    return Math.max(0, after.tax + after.platform.tax - before.tax - before.platform.tax);
  }
  const { items } = buildHistoryItems(data, new Date());
  const monthStart = new Date(year, month, 1);
  const monthEnd = new Date(year, month + 1, 1);
  const yearStart = new Date(year, 0, 1);

  let selfIncome = 0;
  let withheldIncome = 0;
  let selfIncomeFromYearStart = 0;

  for (const { asset, instrument, openDate: open, closedAt } of items) {
    const end = asset.endDate ? parseLocal(asset.endDate) : null;
    // За окна до открытия/после окончания движок сам даёт нулевые дельты,
    // но незачем гонять его на заведомо мёртвых отрезках. Кончившееся в этом
    // году (и закрытое) нужно: его выплаты уже заняли часть лимита.
    if (open >= monthEnd || (end && end < yearStart) || (closedAt && closedAt < yearStart)) continue;

    // Налоговая база — проценты, ВЫПЛАЧЕННЫЕ в этом месяце (НК: по дате
    // выплаты), а не начисленные: вклад с выплатой в конце срока даёт налог
    // целиком в месяце окончания. Один проход на все три границы.
    const [p0, pFrom, pTo] = paidIncomeSeries(asset, instrument, [yearStart, monthStart, monthEnd], closedAt ?? undefined);
    const delta = convert(Math.max(0, pTo - pFrom), asset.currency, data);
    if (asset.taxWithheldByBank) {
      withheldIncome += delta;
      continue;
    }
    selfIncome += delta;
    // Выплачено с 1 января по конец этого месяца — для ступеньки лимита.
    selfIncomeFromYearStart += convert(Math.max(0, pTo - p0), asset.currency, data);
  }

  // Лимит — на весь самостоятельный доход года; берём срез «январь … этот месяц»
  // и вычитаем то, что уже было начислено к началу месяца. Разница — вклад
  // именно этого месяца сверх льготы.
  const yearParams = { ...data.params, taxFreeLimit: taxFreeLimitOf(data, year) };
  const taxToDate = calcTax(selfIncomeFromYearStart, yearParams);
  const priorMonths = selfIncomeFromYearStart - selfIncome;
  const taxBefore = calcTax(Math.max(0, priorMonths), yearParams);
  return Math.max(0, taxToDate - taxBefore) + calcAssetTax(withheldIncome, data.params, 0, true);
}

export interface DayContribution {
  assetId: string;
  instrumentName: string;
  title?: string;
  typeId: string;
  color: string;
  currency: CurrencyCode;
  incomePerDay: number;
  incomePerDayBase: number;
  /** для isEndDay — итоговая сумма к выплате (проценты + тело, если применимо) */
  finalAmount?: number;
  finalAmountBase?: number;
  termProgress?: number;
  isEndDay: boolean;
  capStepped: boolean;
  /** периодическая (не ежедневная) выплата наступает именно в этот день — «заберите» */
  isPayoutDay: boolean;
  /** сколько всего заработано (проценты, не тело) с даты открытия по эту дату */
  accrued: number;
}

/** Вклад КАЖДОГО работавшего в этот день актива в доход дня — включая простые проценты без событий.
 *  Закрытые позже тоже здесь: сумма строк обязана совпасть с днём в monthlyIncomeForecast. */
export function dayContributions(data: AppData, dateIso: string): DayContribution[] {
  const day = parseLocal(dateIso);
  const prevDay = new Date(day);
  prevDay.setDate(prevDay.getDate() - 1);
  const orgById = new Map(data.organizations.map((o) => [o.id, o]));
  const closedLater = buildHistoryItems(data, new Date()).items
    .filter((it) => it.closedAt && day < it.closedAt && it.openDate <= day)
    .flatMap(({ asset, instrument }) => {
      const organization = orgById.get(instrument.organizationId);
      return organization
        ? [{ asset, instrument, organization, derived: calculate(asset, instrument, data.params, day) }]
        : [];
    });
  const views = [...buildAssetViews(data, day), ...closedLater];
  const out: DayContribution[] = [];
  for (const v of views) {
    const open = parseLocal(v.asset.openDate);
    const end = v.asset.endDate ? parseLocal(v.asset.endDate) : null;
    if (open > day || (end && day > end)) continue;
    const isEndDay = end !== null && day.getTime() === end.getTime();
    let capStepped = false;
    if (!isEndDay && open <= prevDay && (!end || prevDay <= end)) {
      const prevDerived = calculate(v.asset, v.instrument, data.params, prevDay);
      capStepped = Math.abs(v.derived.incomePerDay - prevDerived.incomePerDay) > 1e-9;
    }
    const finalAmount = isEndDay ? maturityAmount(v, data) : undefined;

    // Периодическая выплата (мес./кв./полугодие/год) — по графику движка, как и точки в календаре.
    const isPayoutDay = !isEndDay && payoutBoundaryDates(v.asset, v.instrument, dateIso).at(-1) === dateIso;

    out.push({
      assetId: v.asset.id,
      instrumentName: v.instrument.name,
      title: v.asset.title,
      typeId: v.instrument.typeId,
      color: v.organization.color,
      currency: v.asset.currency,
      incomePerDay: v.derived.incomePerDay,
      incomePerDayBase: convert(v.derived.incomePerDay, v.asset.currency, data),
      finalAmount,
      finalAmountBase: finalAmount !== undefined ? convert(finalAmount, v.asset.currency, data) : undefined,
      termProgress: v.derived.termProgress,
      isEndDay,
      capStepped,
      isPayoutDay,
      accrued: v.derived.accrued,
    });
  }
  // Активы с плашкой (реальная выплата/погашение сегодня) — первыми в списке.
  return out.sort((a, b) => {
    const aEvent = a.isEndDay || a.isPayoutDay;
    const bEvent = b.isEndDay || b.isPayoutDay;
    if (aEvent !== bEvent) return aEvent ? -1 : 1;
    return b.incomePerDayBase - a.incomePerDayBase;
  });
}

/**
 * Состояние счёта по дням — честная сумма (тело + начисленное, см. currentValue),
 * от открытия до сегодня. В отличие от assetIncomeSeries НЕ монотонна: реальные
 * снятия видно как провал, пополнения — как скачок вверх, а не сглаженную кривую.
 * Работает при ЛЮБОМ режиме/периоде (ограничений, как у assetBalanceSeries, нет).
 *
 * Точки — не просто равномерный шаг: даты реальных корректировок баланса ВСЕГДА
 * попадают в выборку явно (иначе округление шага может «съесть» ровно тот день,
 * когда был провал/скачок, и график соврёт, показав плато). Между ними — равномерные
 * точки для гладкости. Общее число ограничено maxPoints — по умолчанию под маленький
 * виджет (широкий график может передать своё значение).
 */
export function assetValueSeries(data: AppData, assetId: string, maxPoints = 30): number[] {
  const asset = data.assets.find((a) => a.id === assetId);
  if (!asset) return [];
  const instrument = data.instruments.find((i) => i.id === asset.instrumentId);
  if (!instrument) return [];

  const start = parseLocal(asset.openDate);
  const today = new Date();
  // Закрыт раньше endDate (или у него его вообще нет — бессрочный) — график не
  // должен дорисовывать рост до сегодня, деньги ушли в день закрытия.
  const closedIso = asset.status !== 'active' ? (asset.closedDate ?? closedDateFallback(data, assetId)) : undefined;
  const end = asset.endDate ? parseLocal(asset.endDate) : null;
  const closedAt = closedIso ? parseLocal(closedIso) : null;
  const cap = [end, closedAt].filter((d): d is Date => d !== null && d < today).sort((a, b) => a.getTime() - b.getTime())[0];
  const last = cap ?? today;

  const totalDays = Math.max(0, diffDays(start, last));
  const step = Math.max(1, Math.ceil(totalDays / maxPoints));

  const offsets = new Set<number>();
  for (let k = 0; k <= totalDays; k += step) offsets.add(k);
  offsets.add(totalDays);
  // Даты реальных корректировок — гарантированно в выборке, не полагаемся на шаг.
  for (const adj of asset.balanceAdjustments ?? []) {
    const k = diffDays(start, parseLocal(adj.date));
    if (k >= 0 && k <= totalDays) offsets.add(k);
  }

  const sorted = [...offsets].sort((a, b) => a - b);
  return sorted.map((k) => {
    const day = new Date(start);
    day.setDate(day.getDate() + k);
    return calculate(asset, instrument, data.params, day).currentValue;
  });
}

export interface AssetTimelineEntry {
  /** 'close' — закрытие актива; в assetTimeline не порождается, его добавляет
   *  экран: сумма закрытия берётся из assetOutcome, а тот знает про налог. */
  type: 'open' | 'balance' | 'rate' | 'close' | 'payout';
  /** undefined только у 'open' — это не корректировка, а точка открытия */
  id?: string;
  date: string;
  comment?: string;
  /** для 'open' — сумма/ставка на момент открытия; для 'balance' — сумма после корректировки; для 'rate' — ставка после изменения */
  amount?: number;
  rate?: number;
  /** дельта относительно ПРЕДЫДУЩЕЙ точки ТОГО ЖЕ типа (баланс и ставка — независимые линии) */
  amountDelta?: number;
  rateDelta?: number;
  /** см. BalanceAdjustment.isCorrection — только для 'balance' */
  isCorrection?: boolean;
  /** см. BalanceAdjustment.taxWithheld — только для 'balance' (снятие) */
  taxWithheld?: number;
  /** только для 'payout' — что сделали с процентами. */
  payoutAction?: 'keep' | 'wallet';
  /** см. BalanceAdjustment.kind — только для 'balance' */
  withdrawalKind?: 'body' | 'interest';
}

/**
 * Объединённая история актива — баланс и ставка меняются независимо друг от
 * друга (решение: RateAdjustment симметричен BalanceAdjustment), но на детальной
 * карточке актива их удобнее видеть одной лентой, а не в 2 разных экранах.
 * Дельта каждой записи считается относительно предыдущей точки СВОЕГО типа,
 * а не соседней по дате записи другого типа.
 */
/**
 * Сколько денег РЕАЛЬНО пришло/ушло в этой корректировке.
 *
 * `BalanceAdjustment.amount` — абсолютный баланс ПОСЛЕ операции, а не дельта.
 * Наивная разница с предыдущей записью («400 641 − 500 000») врёт, потому что
 * между этими двумя датами набежали проценты: снял ровно 100 000, а история
 * показывала −99 359, где 641 — это капитализация за 1–5 августа. На счёте с
 * ежедневной капитализацией это заметно на каждой операции.
 *
 * Правильное движение = записанный баланс − тот баланс, который был бы на эту
 * дату БЕЗ этой операции (модель прогоняем только по предыдущим точкам).
 * Для исправлений (`isCorrection`) та же формула даёт ровно расхождение модели
 * с фактом банка — тоже то, что нужно показать.
 */
function balanceMovement(
  asset: Asset,
  points: { date: string; amount: number }[],
  index: number,
  instrument?: FinancialInstrument,
  params?: AppData['params'],
): number {
  const point = points[index];
  if (!instrument || !params) return point.amount - points[index - 1].amount;
  const prior = points.slice(1, index).map((q, k) => {
    const src = q as { date: string; amount: number; id?: string; isCorrection?: boolean; kind?: 'body' | 'interest' };
    // Тип обязателен: без него вывод процентов посчитался бы снятием из тела,
    // и движение следующей операции разошлось бы на сумму этих процентов.
    return { id: src.id ?? `prior-${k}`, date: src.date, amount: src.amount, isCorrection: src.isCorrection, kind: src.kind };
  });
  const before = calculate({ ...asset, balanceAdjustments: prior }, instrument, params, point.date, 0);
  // Исправление — весь остаток в банке, вместе с процентами рядом с телом.
  const { isCorrection } = point as { isCorrection?: boolean };
  return point.amount - (isCorrection ? before.currentValue : before.balanceNow);
}

export function assetTimeline(
  asset: Asset,
  /** нужны, чтобы считать ИСТИННОЕ движение денег — без них дельта наивная (см. balanceMovement) */
  instrument?: FinancialInstrument,
  params?: AppData['params'],
): AssetTimelineEntry[] {
  const balancePoints = [
    { date: asset.openDate, amount: asset.amount },
    ...(asset.balanceAdjustments ?? []).map((a) => ({ id: a.id, date: a.date, amount: a.amount, comment: a.comment, isCorrection: a.isCorrection, taxWithheld: a.taxWithheld, kind: a.kind })),
  ].sort((a, b) => a.date.localeCompare(b.date));

  const ratePoints = [
    { date: asset.openDate, rate: asset.rate },
    ...(asset.rateAdjustments ?? []).map((r) => ({ id: r.id, date: r.date, rate: r.rate, comment: r.comment })),
  ].sort((a, b) => a.date.localeCompare(b.date));

  const entries: AssetTimelineEntry[] = [
    { type: 'open', date: asset.openDate, amount: asset.amount, rate: asset.rate },
  ];

  for (let i = 1; i < balancePoints.length; i++) {
    const p = balancePoints[i] as (typeof balancePoints)[number] & {
      id: string; comment?: string; isCorrection?: boolean; taxWithheld?: number; kind?: 'body' | 'interest';
    };
    // У счёта без капитализации вывод процентов хранится остатком «тело минус
    // сумма», а тело при этом не меняется — показываем то, что на самом деле
    // стало с телом, а не сырую запись (иначе «Доходный» показывал бы 992 664
    // после вывода процентов при миллионе в банке).
    const shownAmount =
      p.kind === 'interest' && instrument && params
        ? calculate(
            {
              ...asset,
              balanceAdjustments: balancePoints.slice(1, i + 1).map((q) => {
                const src = q as { id?: string; date: string; amount: number; isCorrection?: boolean; kind?: 'body' | 'interest' };
                return { id: src.id ?? '', date: src.date, amount: src.amount, isCorrection: src.isCorrection, kind: src.kind };
              }),
            },
            instrument,
            params,
            p.date,
            0,
          ).balanceNow
        : p.amount;
    entries.push({
      type: 'balance',
      id: p.id,
      date: p.date,
      comment: p.comment,
      amount: shownAmount,
      withdrawalKind: p.kind,
      amountDelta: balanceMovement(asset, balancePoints, i, instrument, params),
      isCorrection: p.isCorrection,
      taxWithheld: p.taxWithheld,
    });
  }
  // Выплаты процентов — такое же событие жизни актива, как пополнение: деньги
  // либо легли в тело, либо ушли в кошелёк. Суммы у решений 'keep' не хранятся
  // (движок считает их сам), поэтому берём накопленное во ВСЕХ границах
  // периодов одним проходом и вычитаем соседние — звать calculate по каждой
  // дате нельзя (см. CLAUDE.md).
  const payouts = asset.payouts ?? [];
  if (payouts.length > 0 && instrument) {
    const last = payouts.reduce((m, p) => (p.date > m ? p.date : m), payouts[0].date);
    const bounds = payoutBoundaryDates(asset, instrument, last);
    if (bounds.length > 0) {
      const pts = accrualSeries(asset, instrument, [asset.openDate, ...bounds]);
      const at = new Map(bounds.map((d, i) => [d, i + 1]));
      for (const p of payouts) {
        const i = at.get(p.date);
        if (i === undefined) continue;
        const sum = p.amount ?? Math.max(0, pts[i].accrued - pts[i - 1].accrued);
        entries.push({
          type: 'payout',
          id: p.id,
          date: p.date,
          // Как у обычной корректировки баланса: `amount` — стоимость ПОСЛЕ
          // операции, `amountDelta` — движение. Для человека выплата в кошелёк
          // ничем не отличается от снятия, и выглядеть должна так же.
          amount: pts[i].currentValue,
          amountDelta: p.action === 'wallet' ? -sum : sum,
          payoutAction: p.action,
        });
      }
    }
  }

  for (let i = 1; i < ratePoints.length; i++) {
    const p = ratePoints[i] as (typeof ratePoints)[number] & { id: string; comment?: string };
    entries.push({
      type: 'rate',
      id: p.id,
      date: p.date,
      comment: p.comment,
      rate: p.rate,
      rateDelta: p.rate - ratePoints[i - 1].rate,
    });
  }

  return entries.sort((a, b) => b.date.localeCompare(a.date));
}

export type HeroWindow = number | 'all' | 'year' | 'month';

/**
 * Начало периода: `days` число — скользящее окно N дней назад (напр. «Месяц» — 30);
 * `'year'` — КАЛЕНДАРНЫЙ год (1 января текущего года — сегодня), не диапазон
 * в 365 дней — так график совпадает с будущим годовым снапшотом (2026 — это
 * ровно 2026-й, а не последние 365 дней от сегодня); `'all'` — с даты открытия
 * самого первого актива. Ни один режим не уходит в прошлое дальше даты
 * открытия первого актива — иначе при истории короче периода получается
 * искусственно «мёртвая» зона там, где портфеля ещё физически не было.
 */
function resolvePeriodStart(days: HeroWindow, now: Date, earliestOpen: number): Date {
  if (days === 'all') return new Date(earliestOpen);
  if (days === 'year') {
    const jan1 = new Date(now.getFullYear(), 0, 1);
    return new Date(Math.max(jan1.getTime(), earliestOpen));
  }
  if (days === 'month') {
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    return new Date(Math.max(monthStart.getTime(), earliestOpen));
  }
  const rollingStart = new Date(now);
  rollingStart.setDate(rollingStart.getDate() - (days - 1));
  return new Date(Math.max(rollingStart.getTime(), earliestOpen));
}

/**
 * Реконструкция РЕАЛЬНОГО капитала по дням (тело + начисленные проценты на каждый
 * день, а не только тело) — решение #9: из первичных данных, а не снимков.
 * Учитывает и уже закрытые/архивные активы за те дни, когда они были живы —
 * иначе прошлое занижается всякий раз, когда что-то закрывают. Плюс свободные
 * деньги вне активов (лента `freeCapitalEntries`) — накопленный баланс на
 * каждый день, тем же принципом «из первички», а не текущим числом задним
 * числом на весь график.
 */
export function capitalHistorySeries(data: AppData, days: HeroWindow, now: Date = new Date()): number[] {
  const { items, earliestOpen } = buildHistoryItems(data, now);
  const firstMark = data.iis?.valuations[0];
  const start = resolvePeriodStart(days, now, firstMark
    ? Math.min(earliestOpen, parseLocal(firstMark.date).getTime()) : earliestOpen);

  const marks = (data.iis?.valuations ?? []).map(e => ({
    day: parseLocal(e.date), value: convert(e.amount, 'RUB', data),
  }));
  let mark = -1;
  const freeEntries = data.freeCapitalEntries
    .map((e) => ({ date: parseLocal(e.date), amount: convert(e.amount, e.currency, data) }))
    .sort((a, b) => a.date.getTime() - b.date.getTime());

  const totalDays = Math.max(0, diffDays(start, now));
  const dayList: Date[] = [];
  for (let k = 0; k <= totalDays; k++) {
    const day = new Date(start);
    day.setDate(day.getDate() + k);
    dayList.push(day);
  }

  // Как и в goalsProgress: один проход на актив вместо calculate на каждый день.
  const out = new Array<number>(dayList.length).fill(0);
  for (const { asset, instrument, openDate, closedAt } of items) {
    const series = accrualSeries(asset, instrument, dayList, capPlan(data, asset, now.getFullYear(), now));
    for (let k = 0; k < dayList.length; k++) {
      const day = dayList[k];
      if (openDate > day) continue;
      // `<=`, а не `<`: в день закрытия деньги уже ушли, актив в этот день НЕ
      // считается. Открытие же считается со своего дня включительно — иначе на
      // дне перевода капитала из вклада в новый счёт одни и те же деньги
      // попадали в сумму дважды и график давал ложный пик.
      if (closedAt && closedAt <= day) continue;
      out[k] += convert(series[k].currentValue, asset.currency, data);
    }
  }
  for (let k = 0; k < dayList.length; k++) {
    while (mark + 1 < marks.length && marks[mark + 1].day <= dayList[k]) mark++;
    if (mark >= 0) out[k] += marks[mark].value;
    for (const { date, amount } of freeEntries) {
      if (date <= dayList[k]) out[k] += amount;
    }
  }
  // Один день в периоде (напр. единственный актив открыт сегодня) — график из
  // одной точки нарисовать нельзя и он просто исчезал. Дублируем значение:
  // честная прямая линия лучше пустого места.
  if (out.length === 1) out.push(out[0]);
  return out;
}

/**
 * Сколько реально ЗАРАБОТАНО (начисленные проценты, `accrued`) именно за
 * выбранный период — в отличие от `capitalHistorySeries`, тут пополнения и
 * снятия тела не в счёт, только сам доход. Разница `accrued` на конец и на
 * начало периода по каждому активу (для активов, открытых внутри периода —
 * от даты открытия, т.к. до неё их не существовало).
 */
export function earnedInPeriod(data: AppData, days: HeroWindow, now: Date = new Date()): number {
  const { items, earliestOpen } = buildHistoryItems(data, now);
  const start = resolvePeriodStart(days, now, earliestOpen);

  let earned = 0;
  for (const { asset, instrument, openDate, closedAt } of items) {
    const end = closedAt && closedAt < now ? closedAt : now;
    if (end < start || openDate > end) continue;
    const effectiveStart = openDate > start ? openDate : start;
    const endAccrued = calculate(asset, instrument, data.params, end, 0).accrued;
    const startAccrued = calculate(asset, instrument, data.params, effectiveStart, 0).accrued;
    earned += convert(endAccrued - startAccrued, asset.currency, data);
  }
  return earned;
}

/**
 * Помесячный доход за год: столбик вверх — заработано, вниз — налог.
 *
 * Заработанное считается тем же способом, что и `earnedInPeriod` — разницей
 * НАКОПЛЕННОГО на границах окна, а не суммой дневных ставок: так корректно
 * учитываются капитализация, изменения ставки и пополнения внутри месяца.
 * Закрытые активы участвуют в тех месяцах, когда были живы (buildHistoryItems),
 * иначе прошлое занижалось бы после каждого закрытия.
 *
 * Налог даётся в двух видах, и это НЕ противоречие:
 *  - `tax` — плоский (ставка × доход месяца). Им рисуются столбики: та же
 *    «грязная» методика, что в налоговой карточке аналитики и на карточке
 *    актива, поэтому соседние экраны сходятся между собой.
 *  - `taxWithLimit` — как платится на самом деле: необлагаемый лимит один на
 *    год, поэтому раскладывается ХРОНОЛОГИЧЕСКИ по нарастающему доходу (первые
 *    месяцы года выходят с нулём, пока лимит не выбран). Активы с
 *    `taxWithheldByBank` лимит не делят — у них свой правовой режим, плоско
 *    (см. calcAssetTax).
 */
export interface MonthIncomeRow {
  /** 0..11 */
  month: number;
  earned: number;
  /** плоский: ставка × доход месяца */
  tax: number;
  /** с учётом годового необлагаемого лимита, разложенного по месяцам */
  taxWithLimit: number;
  /**
   * Налог, УЖЕ удержанный площадкой. Этих денег на счёте никогда не было, и
   * лимит к ним отношения не имеет — заплачено и забыто.
   */
  taxWithheld: number;
  /**
   * Налог, который предстоит заплатить САМОМУ. Деньги пока лежат у тебя, но
   * они не твои — именно эту сумму имеет смысл откладывать отдельно.
   * Считается с лимитом, поэтому в начале года обычно нулевой.
   */
  taxSelf: number;
  /** Сколько составил бы taxSelf без льготы — «старая цена» для зачёркивания. */
  taxSelfFlat: number;
  /** Доход месяца по активам, налог с которых платишь САМ (они делят лимит). */
  earnedSelf: number;
  /** Проценты, ВЫПЛАЧЕННЫЕ в этом месяце, — налоговая база по НК (по дате
   *  выплаты). От неё считаются все tax* этой строки; earned — начисление. */
  paidSelf: number;
  paidWithheld: number;
  /** сколько активов было живо в этом месяце */
  assets: number;
}

export interface MonthIncomeYear {
  year: number;
  /** только месяцы, которые уже начались (текущий — частичный, до сегодня) */
  months: MonthIncomeRow[];
  totalEarned: number;
  totalTax: number;
  totalTaxWithLimit: number;
  totalTaxWithheld: number;
  totalTaxSelf: number;
}

export function monthlyIncomeHistory(source: AppData, year: number, now: Date = new Date()): MonthIncomeYear {
  const data = dataForYear(source, year, now);
  const { items } = buildHistoryItems(data, now);
  const rate = data.params.taxRate / 100;
  // Лимит именно этого года (см. taxFreeLimitOf): прошлый год нельзя считать по нынешнему.
  const limit = taxFreeLimitOf(data, year, now);
  const agent = isAgentYear(year);

  const lastMonth = year === now.getFullYear() ? now.getMonth() : 11;
  const months: MonthIncomeRow[] = [];

  // Налоговая база месяца — ВЫПЛАЧЕННЫЕ в нём проценты (НК), а столбик дохода —
  // начисленные. Выплаты — одним проходом на все границы месяцев сразу.
  const monthEdges: Date[] = [];
  for (let m = 0; m <= lastMonth + 1; m++) {
    const edge = new Date(year, m, 1);
    monthEdges.push(edge > now ? now : edge);
  }
  const paidByItem = items.map(({ asset, instrument, closedAt }) =>
    paidIncomeSeries(asset, instrument, monthEdges, closedAt ?? undefined));

  // С 2027 года налог месяца — разница соседних точек общего расчёта года.
  const curve = agent ? taxCurve(data, year, monthEdges, now) : undefined;

  // Нарастающие итоги для раскладки лимита по месяцам.
  let cumSelf = 0;
  let cumSelfTax = 0;

  for (let m = 0; m <= lastMonth; m++) {
    const start = new Date(year, m, 1);
    // Граница месяца — ПЕРВОЕ ЧИСЛО СЛЕДУЮЩЕГО, а не последнее текущего. Иначе
    // окна не стыкуются: январь считался по 31-е, февраль начинался с 1-го, и
    // сутки на каждой границе не попадали никуда — за 7 границ терялась неделя
    // дохода, и итог года расходился с «Доходом за период» в шапке аналитики.
    // Со стыковкой сумма месяцев тождественно равна accrued(now) − accrued(1 янв).
    const nextStart = new Date(year, m + 1, 1);
    // Текущий месяц обрезаем сегодняшним днём — столбик растёт по ходу месяца.
    const end = nextStart > now ? now : nextStart;
    if (start > now) break;

    let earnedSelf = 0;
    let earnedWithheld = 0;
    let paidSelf = 0;
    let paidWithheld = 0;
    let alive = 0;

    for (let k = 0; k < items.length; k++) {
      const { asset, instrument, openDate, closedAt } = items[k];
      const paidDelta = convert(Math.max(0, paidByItem[k][m + 1] - paidByItem[k][m]), asset.currency, data);
      const platform = isPlatformTaxed(asset, instrument, year);
      if (platform) paidWithheld += paidDelta;
      else paidSelf += paidDelta;
      const assetEnd = closedAt && closedAt < end ? closedAt : end;
      if (assetEnd < start || openDate > assetEnd) continue;
      const from = openDate > start ? openDate : start;
      alive += 1;
      const a1 = calculate(asset, instrument, data.params, assetEnd, 0).accrued;
      const a0 = calculate(asset, instrument, data.params, from, 0).accrued;
      const delta = convert(a1 - a0, asset.currency, data);
      if (platform) earnedWithheld += delta;
      else earnedSelf += delta;
    }

    const earned = earnedSelf + earnedWithheld;

    cumSelf += paidSelf;
    const cumSelfTaxNow = DEPOSIT_TAX_EXEMPT_YEARS.has(year) ? 0 : Math.max(0, cumSelf - limit) * rate;
    const selfTaxThisMonth = cumSelfTaxNow - cumSelfTax;
    cumSelfTax = cumSelfTaxNow;

    const taxWithheld = paidWithheld * rate;
    if (curve) {
      const [a, b] = [curve[m], curve[m + 1]];
      const withheld = b.withheld + b.platform.tax - a.withheld - a.platform.tax;
      const self = b.toPay - a.toPay;
      months.push({
        month: m, earned,
        // Лимит уже учтён везде, «налог без льготы» с 2027 года не показываем.
        tax: withheld + self, taxWithLimit: withheld + self,
        taxWithheld: withheld, taxSelf: self, taxSelfFlat: self,
        earnedSelf, paidSelf, paidWithheld, assets: alive,
      });
      continue;
    }
    months.push({
      month: m,
      earned,
      tax: (paidSelf + paidWithheld) * rate,
      taxWithLimit: selfTaxThisMonth + taxWithheld,
      taxWithheld,
      taxSelf: selfTaxThisMonth,
      taxSelfFlat: paidSelf * rate,
      earnedSelf,
      paidSelf,
      paidWithheld,
      assets: alive,
    });
  }

  return {
    year,
    months,
    totalEarned: months.reduce((s, r) => s + r.earned, 0),
    totalTax: months.reduce((s, r) => s + r.tax, 0),
    totalTaxWithLimit: months.reduce((s, r) => s + r.taxWithLimit, 0),
    totalTaxWithheld: months.reduce((s, r) => s + r.taxWithheld, 0),
    totalTaxSelf: months.reduce((s, r) => s + r.taxSelf, 0),
  };
}

function incomeRunRateOn(data: AppData, day: Date): number {
  const instrById = new Map(data.instruments.map((i) => [i.id, i]));
  let sum = 0;
  for (const a of data.assets) {
    if (a.status !== 'active') continue;
    const instrument = instrById.get(a.instrumentId);
    if (!instrument) continue;
    if (parseLocal(a.openDate) > day) continue;
    if (a.endDate && parseLocal(a.endDate) < day) continue;
    const derived = calculate(a, instrument, data.params, day, 0);
    sum += convert(derived.incomePerDay, a.currency, data);
  }
  return sum;
}

/** История текущего дневного дохода: учитывает пополнения/снятия и изменения ставок. */
export function incomeRunRateSeries(data: AppData, days = 30, now: Date = new Date()): number[] {
  const dayList: Date[] = [];
  for (let k = days - 1; k >= 0; k--) {
    const day = new Date(now);
    day.setDate(day.getDate() - k);
    dayList.push(day);
  }

  // Один проход на актив вместо calculate на каждый день (см. accrualSeries).
  const instrById = new Map(data.instruments.map((i) => [i.id, i]));
  const series = new Array<number>(dayList.length).fill(0);
  for (const a of data.assets) {
    if (a.status !== 'active') continue;
    const instrument = instrById.get(a.instrumentId);
    if (!instrument) continue;
    const points = accrualSeries(a, instrument, dayList, capPlan(data, a, now.getFullYear(), now));
    for (let k = 0; k < dayList.length; k++) {
      const day = dayList[k];
      // Те же границы, что и раньше: до открытия и после окончания актив в
      // темп не входит.
      if (parseLocal(a.openDate) > day) continue;
      if (a.endDate && parseLocal(a.endDate) < day) continue;
      series[k] += convert(points[k].incomePerDay, a.currency, data);
    }
  }
  return series;
}

/**
 * Темп дохода: «месяц назад» — среднее за окно `windowDays` СТАРШИХ дней
 * 60-дневной истории (не значение ровно N дней назад, которое целиком
 * зависит от случайного события в тот день — пополнения, правки ставки),
 * «сегодня» — буквальное сегодняшнее значение (тот же incomeRunRateOn, что
 * видно и на главной). Раньше «сегодня» тоже было средним по последним 30
 * дням — если за месяц добавлялись новые активы, средняя размазывалась вниз
 * и расходилась с честной цифрой на главной, хотя подпись обещала «сегодня».
 */
export function incomePaceWindows(
  data: AppData,
  windowDays = 30,
  now: Date = new Date(),
): { prev: number; now: number } {
  const series = incomeRunRateSeries(data, windowDays * 2, now);
  const avg = (arr: number[]) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
  return { prev: avg(series.slice(0, windowDays)), now: incomeRunRateOn(data, now) };
}

export interface PeriodComparison {
  capitalNow: number;
  capitalPrev: number;
  incomeNow: number;
  incomePrev: number;
}

/** Сравнение «сейчас vs ~30 дней назад» (реконструкция). */
export function monthComparison(data: AppData, now: Date = new Date()): PeriodComparison {
  const prev = new Date(now);
  prev.setDate(prev.getDate() - 30);
  const cap = capitalHistorySeries(data, 31);
  return {
    capitalNow: cap[cap.length - 1] ?? 0,
    capitalPrev: cap[0] ?? 0,
    incomeNow: incomeRunRateOn(data, now),
    incomePrev: incomeRunRateOn(data, prev),
  };
}

/** Реконструкция: кумулятивный дневной доход портфеля за последние N дней (для sparkline). */
export function incomeSparkline(data: AppData, days = 30): number[] {
  const today = new Date();
  const series: number[] = [];
  let cumulative = 0;
  for (let k = days - 1; k >= 0; k--) {
    const day = new Date(today);
    day.setDate(day.getDate() - k);
    let dayIncome = 0;
    for (const a of data.assets) {
      if (a.status !== 'active') continue;
      if (parseLocal(a.openDate) > day) continue;
      if (a.endDate && parseLocal(a.endDate) < day) continue;
      dayIncome += convert((a.amount * a.rate) / 100 / daysInYear(day), a.currency, data);
    }
    cumulative += dayIncome;
    series.push(cumulative);
  }
  return series;
}

/** Ключевая ставка на дату `at` (последняя точка не позже неё). История — «новые сверху». */
function keyRateAt(history: KeyRatePoint[], at: string): number {
  let cur = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].date <= at) cur = history[i].rate;
    else break;
  }
  return cur;
}

/**
 * Фиксирует налоговую статистику за календарный ГОД: считаем доход каждого
 * актива, заработанный именно В ГРАНИЦАХ этого года (не с открытия), делим
 * на «удержит банк сам» / «доплатить самому» по флагу актива. Лимит — по
 * максимальной ключевой ставке года (не текущей!), чтобы не «плыл» задним числом.
 */
export function computeTaxYearRecord(data: AppData, year: number): TaxYearRecord {
  // С 2027 года — тем же расчётом, что и все экраны (taxCurve), только без демо.
  if (isAgentYear(year)) {
    const real = {
      ...data,
      assets: data.assets.filter((a) => !a.isDemo),
      taxYearRecords: data.taxYearRecords.filter((r) => r.year !== year),
    };
    const [p] = taxCurve(real, year, [`${year + 1}-01-01`]);
    return {
      id: uid('taxyr-'),
      year,
      createdAt: new Date().toISOString(),
      // Лимит года — по ставкам ПРЕДЫДУЩЕГО (см. taxFreeLimitForYear).
      keyRateUsed: maxKeyRateForYear(data.keyRateHistory, year - 1),
      taxFreeLimit: p.limit,
      taxableIncome: p.paid + p.platform.income,
      taxDue: p.tax + p.platform.tax,
      taxWithheld: p.withheld + p.platform.tax,
      taxToPaySelf: p.toPay,
      frozen: frozenYearParams(data),
    };
  }
  const jan1 = `${year}-01-01`;
  // Конец года — 1 января СЛЕДУЮЩЕГО: accrued на дату не включает сам этот
  // день, и с «31 декабря» последний день года терялся (на 10 млн под 18% —
  // ~4 900 ₽ дохода). Так же стыкуются monthlyIncomeHistory и yearSegments.
  const dec31 = `${year + 1}-01-01`;
  const yearParams = { ...data.params };

  const instrById = new Map(data.instruments.map((i) => [i.id, i]));
  let withheldIncome = 0;
  let selfIncome = 0;

  for (const asset of data.assets) {
    if (asset.isDemo) continue;
    const instrument = instrById.get(asset.instrumentId);
    if (!instrument) continue;
    // Доход года — проценты, ВЫПЛАЧЕННЫЕ в этом году (НК: по дате выплаты).
    // Закрытый актив выплачивает всё начисленное в день закрытия.
    const closedIso = asset.status !== 'active'
      ? asset.closedDate ?? closedDateFallback(data, asset.id)
      : undefined;
    const [before, after] = paidIncomeSeries(asset, instrument, [jan1, dec31], closedIso);
    const income = convert(Math.max(0, after - before), asset.currency, data);
    if (income <= 0) continue;
    if (asset.taxWithheldByBank) withheldIncome += income;
    else selfIncome += income;
  }

  const keyRateUsed = maxKeyRateForYear(data.keyRateHistory, year);
  const taxFreeLimit = taxFreeLimitOf(data, year, new Date(year + 1, 0, 1));
  const taxableIncome = withheldIncome + selfIncome;
  // Лимит года — льгота только для «доплатить самому»; «удержит банк» считается
  // отдельно и плоско (свой правовой режим, см. calcAssetTax), не пропорцией.
  // За 2021–2022 проценты по вкладам не облагались вовсе (см. DEPOSIT_TAX_EXEMPT_YEARS).
  const taxToPaySelf = DEPOSIT_TAX_EXEMPT_YEARS.has(year)
    ? 0
    : calcTax(selfIncome, { ...yearParams, taxFreeLimit });
  const taxWithheld = calcAssetTax(withheldIncome, yearParams, 0, true);
  const taxDue = taxToPaySelf + taxWithheld;

  return {
    id: uid('taxyr-'),
    year,
    createdAt: new Date().toISOString(),
    keyRateUsed,
    taxFreeLimit,
    taxableIncome,
    taxDue,
    taxWithheld,
    taxToPaySelf,
    frozen: frozenYearParams(data),
  };
}

// ---------- Цели ----------

export interface GoalProgress {
  goal: Goal;
  filledAmount: number; // в основной валюте
  targetAmount: number; // в основной валюте
  progressPct: number; // 0..100
  isComplete: boolean;
  /** дней до цели по текущему темпу дохода — с учётом того, что перед ней в
   *  очереди могут стоять ещё не заполненные цели (водопад). null — доход
   *  сейчас нулевой, оценить нельзя. */
  daysRemaining: number | null;
  /** сколько дохода досталось этой цели за сегодня (может быть 0, если цель
   *  ещё не в очереди на заполнение или уже заполнена). */
  deltaToday: number;
  /** сколько дней заняло достижение цели, от startDate до момента заполнения —
   *  только для уже выполненных; null, если ещё не заполнена. */
  completedInDays: number | null;
}

/**
 * Прогресс по целям — водопад: реальный НАЧИСЛЕННЫЙ доход портфеля по дням
 * (не тело активов, только доход) льётся в цели в порядке createdAt (старшая
 * первой); после заполнения одной — остаток того же дня уходит в следующую.
 * Деньги между «корзинами» физически не переносятся — чисто прогнозная
 * надстройка поверх движка, на реальные расчёты (налог, доход и т.д.) не
 * влияет никак.
 *
 * Если startDate цели раньше даты открытия первых активов — за эти дни
 * начисленного дохода в природе не было, доход за них 0, прогресс начинает
 * копиться только с появлением реальных активов.
 */
export function goalsProgress(data: AppData, now: Date = new Date()): GoalProgress[] {
  // Архивные цели тоже участвуют в симуляции (не пропадают из «Завершённых»
  // просто из-за архивации), но перестают получать доход с момента архивации
  // (archivedAt) — до этого момента история копится как обычно.
  const allAmount = data.goals
    .filter((g) => (g.status === 'active' || g.status === 'archived') && (g.kind ?? 'amount') === 'amount')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (allAmount.length === 0) return [];
  const archivedCutoff = (g: Goal) => new Date(g.archivedAt ?? g.createdAt);

  const { items } = buildHistoryItems(data, now);
  const earliestGoalStart = Math.min(...allAmount.map((g) => parseLocal(g.startDate).getTime()));
  const seriesStart = new Date(Math.min(earliestGoalStart, now.getTime()));
  const totalDays = Math.max(0, diffDays(seriesStart, now));

  // Дневной ряд НАЧИСЛЕННОГО дохода всего портфеля (в основной валюте) —
  // та же техника посегментного прохода, что в capitalHistorySeries, только
  // берём accrued (доход), а не currentValue (тело+доход).
  // Дни считаем по КАЖДОМУ активу разом (accrualSeries), а не вызовом
  // calculate на каждый день: тот проходит всю жизнь актива от открытия, и на
  // длинной цели получался квадрат по дням — на ежедневной капитализации это
  // десятки секунд на каждое изменение данных.
  const days: Date[] = [];
  for (let k = 0; k <= totalDays; k++) {
    const day = new Date(seriesStart);
    day.setDate(day.getDate() + k);
    days.push(day);
  }

  const totals = new Array<number>(days.length).fill(0);
  for (const { asset, instrument, openDate, closedAt } of items) {
    // После закрытия актив «замирает»: доход по нему больше не растёт, но и
    // не пропадает из накопленного — поэтому дату зажимаем, а не выкидываем.
    const samples = days.map((day) => (closedAt && closedAt < day ? closedAt : day));
    const series = accrualSeries(asset, instrument, samples);
    for (let k = 0; k < days.length; k++) {
      if (openDate > samples[k]) continue;
      totals[k] += convert(series[k].accrued, asset.currency, data);
    }
  }

  const dailyIncome: number[] = [];
  let prevAccrued = 0;
  for (let k = 0; k < days.length; k++) {
    dailyIncome.push(k === 0 ? 0 : totals[k] - prevAccrued);
    prevAccrued = totals[k];
  }

  const targets = new Map<string, number>(allAmount.map((g) => [g.id, convert(g.targetAmount, g.currency, data)]));
  const filled = new Map<string, number>(allAmount.map((g) => [g.id, 0]));
  const filledBeforeToday = new Map<string, number>();
  const completedDayIdx = new Map<string, number | null>(allAmount.map((g) => [g.id, null]));

  for (let k = 0; k <= totalDays; k++) {
    if (k === totalDays) {
      // Срез ДО распределения дохода «сегодня» — разница с финальным
      // состоянием и даёт «на сколько цель стала ближе сегодня».
      for (const g of allAmount) filledBeforeToday.set(g.id, filled.get(g.id)!);
    }
    let remaining = dailyIncome[k];
    if (remaining <= 0) continue;
    const day = new Date(seriesStart);
    day.setDate(day.getDate() + k);
    for (const g of allAmount) {
      if (remaining <= 0) break;
      if (parseLocal(g.startDate) > day) continue;
      if (g.status === 'archived' && day > archivedCutoff(g)) continue;
      const target = targets.get(g.id)!;
      const have = filled.get(g.id)!;
      if (have >= target) continue;
      const take = Math.min(remaining, target - have);
      const newHave = have + take;
      filled.set(g.id, newHave);
      remaining -= take;
      if (newHave >= target && completedDayIdx.get(g.id) === null) completedDayIdx.set(g.id, k);
    }
  }

  // Темп «сейчас» — сглаженный run-rate движка, не дневная точка из ряда
  // (та шумная: выходные/капитализация дают неровные дельты день-в-день).
  const currentDailyIncome = analyticsSummary(data, now).incomePerDay;

  let cumulativeRemaining = 0;
  const out: GoalProgress[] = [];
  for (const g of allAmount) {
    const target = targets.get(g.id)!;
    const have = filled.get(g.id)!;
    const isComplete = have >= target;
    // Архивная цель больше не в очереди — её остаток не должен раздувать
    // оценку «дней до цели» для тех, кто реально ждёт своей очереди.
    if (g.status === 'active') cumulativeRemaining += Math.max(0, target - have);
    const startOffset = Math.max(0, diffDays(seriesStart, parseLocal(g.startDate)));
    const dayIdx = completedDayIdx.get(g.id) ?? null;
    out.push({
      goal: g,
      filledAmount: have,
      targetAmount: target,
      progressPct: target > 0 ? Math.min(100, (have / target) * 100) : 100,
      isComplete,
      daysRemaining: g.status === 'active' && !isComplete && currentDailyIncome > 0 ? Math.ceil(cumulativeRemaining / currentDailyIncome) : null,
      deltaToday: Math.max(0, have - (filledBeforeToday.get(g.id) ?? 0)),
      completedInDays: dayIdx !== null ? Math.max(0, dayIdx - startOffset) : null,
    });
  }
  return out;
}

export interface GoalMetric {
  goal: Goal;
  currentValue: number; // в основной валюте (для incomeRate — за period цели)
  targetValue: number; // в основной валюте
  progressPct: number; // 0..100
  isComplete: boolean;
  /** только для kind === 'capital': грубая оценка по текущему темпу дохода
   *  (капитал растёт доходом, без учёта будущих пополнений/снятий). Для
   *  incomeRate не считается — цель не накопительная, «ждать дни» бессмысленно. */
  daysRemaining: number | null;
}

/**
 * Цели-измерители («Темп дохода», «Размер капитала») — не копилки: каждая
 * мгновенно сравнивает текущее состояние портфеля с целью, без очереди и
 * водопада (в отличие от goalsProgress). Прогресс может как расти, так и
 * падать вместе с реальными показателями.
 */
export function standaloneGoalsProgress(data: AppData, now: Date = new Date()): GoalMetric[] {
  // Архивные тоже считаем (не только активные) — это живое сравнение с
  // текущим состоянием портфеля, а не накопление, окно тут не нужно: если
  // цель архивная, но всё ещё (или снова) достигнута — это просто факт.
  const active = data.goals
    .filter((g) => (g.status === 'active' || g.status === 'archived') && (g.kind === 'incomeRate' || g.kind === 'capital'))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (active.length === 0) return [];

  const ps = portfolioSummary(data, now);
  const grandCapital = ps.workingCapital + iisCapital(data) + freeCapitalBalance(data);

  return active.map((g) => {
    const targetValue = convert(g.targetAmount, g.currency, data);
    const currentValue =
      g.kind === 'incomeRate'
        ? (g.incomeRatePeriod === 'month' ? ps.incomePerMonth : ps.incomePerDay)
        : grandCapital;
    const isComplete = currentValue >= targetValue;
    const daysRemaining =
      g.kind === 'capital' && !isComplete && ps.incomePerDay > 0
        ? Math.ceil((targetValue - currentValue) / ps.incomePerDay)
        : null;
    return {
      goal: g,
      currentValue,
      targetValue,
      progressPct: targetValue > 0 ? Math.min(100, (currentValue / targetValue) * 100) : 100,
      isComplete,
      daysRemaining,
    };
  });
}
