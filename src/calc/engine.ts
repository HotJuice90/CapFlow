import type {
  Asset,
  BalanceAdjustment,
  CalcParams,
  CapitalizationMode,
  DerivedValues,
  FinancialInstrument,
  PayoutPeriod,
} from '@/domain/types';
import { KEY_RATE_HISTORY } from '@/domain/keyRateHistory';
import { taxFreeLimitForYear } from '@/rates/keyRate';
import { bankWithheld, exemptDeposit, FLAT_RATE, isAgentYear, isPlatformTaxed } from './ndfl';
import { calcAssetTax, DEPOSIT_TAX_EXEMPT_YEARS } from './tax';
import { addDays, clamp, dayIndex, daysInMonth, daysInYear, diffDays, parseLocal, yearShare } from './dayCount';

/** Версия движка — пишется в Snapshot, чтобы история не «плыла» при смене формул. */
export const ENGINE_VERSION = '1.4.0';

/**
 * Годовой сегмент: кусок жизни срочного актива внутри одного календарного года.
 *
 * Нужен потому, что срок вклада больше не укладывается в год: вклад с 2026-07-01
 * по 2027-02-01 живёт в двух налоговых периодах, а налог считается по году. При
 * этом `incomeTotalTerm` остаётся «весь срок одной суммой» — его показывает
 * плитка «придёт …», где человек ждёт одно число.
 */
export interface YearSegment {
  year: number;
  /** Окно внутри года (ISO), `to` — исключающая граница: 1 января следующего
   *  года, у последнего сегмента — день после окончания. */
  from: string;
  to: string;
  /** Доход этого года ПО ВЫПЛАТАМ (налоговая база по НК): paidIncomeSeries на
   *  границах окна — та же база, что в computeTaxYearRecord и налоге календаря. */
  income: number;
  /** Год уже закончился — доход в нём ФАКТ, а не прогноз. */
  past: boolean;
  /** Год идёт сейчас — часть дохода факт, часть прогноз. */
  current: boolean;
  /** Налог этого года: доход сегмента сверх необлагаемого лимита ЭТОГО года.
   *  Заполняет calculate (yearSegments сам по себе параметров налога не знает). */
  tax?: number;
  /** Лимит года ещё не известен (год не начался) и взят по ТЕКУЩЕЙ ключевой
   *  ставке — UI подписывает «~ по текущей ставке». С началом года пересчитается. */
  limitByCurrentRate?: boolean;
}

/**
 * Налоговый контекст по годам для calculate — нужен только срочным с
 * переходом через год. Ключ — календарный год.
 *  - `limitUsedByYear`: сколько лимита года уже заняли другие активы портфеля;
 *  - `limitForYear`: необлагаемый лимит года (для прошедших — по истории ключевой).
 * Чего нет в контексте, движок досчитывает сам: текущий год — `params.taxFreeLimit`
 * и `limitAlreadyUsed`, будущий — 1 млн × `params.keyRate`, занято — 0.
 */
export type CapPlan = Record<number, { day: string; fraction: number }>;
export interface TaxYearsContext {
  capPlan?: CapPlan;
  limitUsedByYear?: Record<number, number>;
  limitForYear?: Record<number, number>;
  /** Ставка на проценты по годам с 2027, % (ступень прочего дохода). Нет — 13. */
  rateForYear?: Record<number, number>;
  /** Годы, лимит которых ещё может измениться. Нет — решает сам движок. */
  estimatedYears?: number[];
}

export function periodsPerYear(period: PayoutPeriod | undefined): number {
  switch (period) {
    case 'daily': return 365;
    case 'monthly': return 12;
    case 'quarterly': return 4;
    case 'semiannual': return 2;
    case 'annual': return 1;
    default: return 12; // разумный дефолт для капитализации
  }
}

interface BalancePoint {
  date: string; // ISO 'YYYY-MM-DD'
  amount: number;
  /** см. BalanceAdjustment.isCorrection — точка открытия им никогда не бывает */
  isCorrection?: boolean;
  /** см. BalanceAdjustment.kind */
  kind?: 'body' | 'interest';
}

interface RatePoint {
  date: string; // ISO 'YYYY-MM-DD'
  rate: number; // годовая ставка, %
}

/**
 * Точки изменения баланса (открытие + пополнения/снятия), отсортированные по дате.
 * Открытие — всегда первая точка, даже если корректировок нет.
 */
function balanceTimeline(asset: Asset): BalancePoint[] {
  const points: BalancePoint[] = [
    { date: asset.openDate, amount: asset.amount },
    ...(asset.balanceAdjustments ?? []).map((a) => ({
      date: a.date, amount: a.amount, isCorrection: a.isCorrection, kind: a.kind,
    })),
  ];
  return points.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Точки изменения СТАВКИ (открытие + история изменений) — тот же принцип, что
 * и у баланса, только банк меняет не сумму, а процент (актуально для НС).
 */
function rateTimeline(asset: Asset): RatePoint[] {
  const points: RatePoint[] = [
    { date: asset.openDate, rate: asset.rate },
    ...(asset.rateAdjustments ?? []).map((r) => ({ date: r.date, rate: r.rate })),
  ];
  return points.sort((a, b) => a.date.localeCompare(b.date));
}

/** Ставка, действующая на дату `at` (последняя точка ставки не позже `at`). */
/** То же, что rateAt, но по индексам дней — для горячего прохода walkAccrual. */
function rateAtIdx(timeline: { idx: number; rate: number }[], at: number): number {
  let cur = timeline[0].rate;
  for (const p of timeline) {
    if (p.idx <= at) cur = p.rate;
    else break;
  }
  return cur;
}

function rateAt(timeline: RatePoint[], at: string | Date): number {
  let cur = timeline[0].rate;
  for (const p of timeline) {
    if (diffDays(p.date, at) >= 0) cur = p.rate;
    else break;
  }
  return cur;
}

/**
 * Единый проход по ОБЪЕДИНЁННЫМ границам баланса, ставки и (при капитализации)
 * периодов капитализации — считает и текущее тело счёта, и накопленный доход
 * за один проход, посегментно.
 *
 * На дате явной корректировки баланса тело ПЕРЕЗАПИСЫВАЕТСЯ — это факт из банка,
 * он главнее любой модельной оценки роста. На дате смены только ставки (без
 * корректировки баланса) тело продолжает расти как считала модель — капитализация
 * не прерывается, просто дальше по новой ставке. Простой процент (не капитализация)
 * не растит тело вовсе — между сегментами меняется только применяемая ставка.
 *
 * Обычная корректировка (пополнение/снятие) — реальное движение денег: доход за
 * предыдущий отрезок всё равно считается по формуле (ставка × дни), просто на
 * старом теле. А вот `isCorrection` — это НЕ движение денег, а «модель разошлась
 * с фактом банка» (см. BalanceAdjustment.isCorrection): для такой точки доход за
 * ПРЕДЫДУЩИЙ отрезок берём как факт (новый остаток минус старый), а не по формуле —
 * иначе «Начислено» продолжает копить доход, которого по факту не было.
 *
 * Без капитализации исправление — это ВЕСЬ остаток в банке, вместе с процентами,
 * лежавшими рядом с телом. Поэтому они ложатся в тело и сверху больше не висят,
 * иначе считались бы дважды. Факт раскладывается поровну по дням отрезка: любая
 * дата внутри него (граница года, точка графика) видит долю факта, а не формулу,
 * и ответ не зависит от того, какие ещё даты запросили. Отрезок начинается с
 * последней операции или выплаты: уже выплаченное задним числом не меняем.
 * Исправление с датой в будущем до своего дня ни на что не влияет.
 *
 * Периоды капитализации отсчитываются ФИКСИРОВАННЫМ шагом от даты открытия —
 * независимо от того, где внутри периода банк менял ставку. Если считать
 * «целые периоды» на каждом отрезке между чекпоинтами баланса/ставки отдельно
 * (как было раньше), то при частых изменениях ставки (обычное дело у
 * накопительных счетов) почти каждый отрезок короче одного периода — и
 * `Math.floor` на нём даёт 0 капитализированных периодов, доход молча
 * теряется. Поэтому проценты внутри периода копятся как простые (в `pending`,
 * на стартовом теле периода) и сворачиваются в тело ровно на границе периода —
 * так же, как это делает банк.
 */
/**
 * Тот же проход, но с ВЫБОРКОЙ в нескольких точках сразу (даты по возрастанию).
 *
 * Нужен там, где раньше считали «с нуля на каждый день»: история капитала и
 * прогресс целей звали calculate на каждый день периода, а каждый такой вызов
 * сам проходит всю жизнь актива от открытия — получается квадрат по дням. При
 * ежедневной капитализации на трёхлетнем счёте это десятки секунд.
 *
 * Разрезать сегмент лишней точкой безопасно: внутри сегмента ставка и тело
 * постоянны, доход копится линейно, а сворачивание в тело происходит только на
 * границах периодов капитализации — их набор от выборки не зависит.
 */
/** Порог суммы и ставка сверх него (см. Asset.rateCapAmount). */
export interface RateTier {
  cap: number;
  rateAbove: number;
}

/** Порог из актива — только если задан целиком, иначе ступеньки нет. */
function tierOf(asset: Asset): RateTier | undefined {
  const cap = asset.rateCapAmount;
  const rateAbove = asset.rateAboveCap;
  if (cap === undefined || rateAbove === undefined || cap <= 0) return undefined;
  return { cap, rateAbove };
}

/**
 * Доход за ГОД на данное тело: до порога — основная ставка, сверх — своя.
 * Без порога это обычное «тело × ставка», поэтому вызывать можно везде.
 */
function annualYield(base: number, rate: number, tier?: RateTier): number {
  if (!tier || base <= tier.cap) return base * (rate / 100);
  return tier.cap * (rate / 100) + (base - tier.cap) * (tier.rateAbove / 100);
}

const PAYOUT_STEP_MONTHS: Partial<Record<string, number>> = {
  monthly: 1,
  quarterly: 3,
  semiannual: 6,
  annual: 12,
};

/**
 * Точка «реализации» выплаты: что происходит с накопленным в эту дату.
 *
 * `skip` — граница периода ДО даты включения правила: денег она не двигает, но
 * сдвигает базу, от которой считается следующая выплата. Без неё первая же
 * выплата после включения забрала бы весь хвост, накопленный за всю прошлую
 * жизнь актива, — а мы договорились прошлое не трогать.
 */
interface Realisation {
  withheld?: number;
  idx: number;
  action: 'keep' | 'wallet' | 'skip';
  /** Факт из записи пользователя; нет — движок берёт накопленное с прошлой границы. */
  amount?: number;
}

function isoOf(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** ISO-дата из того, что приходит снаружи: строки или Date. */
function isoAny(d: string | Date): string {
  return typeof d === 'string' ? d : isoOf(d);
}

/**
 * Даты выплат процентов — от открытия до указанной даты включительно.
 *
 * У НАКОПИТЕЛЬНОГО счёта (бессрочного) расчётный период — календарный месяц, и
 * проценты приходят первого числа следующего: так написано в условиях банка, и
 * так это и работает — два счёта, открытые 1 и 11 августа, платят в один день.
 * Раньше период отсчитывался от даты открытия, и второй счёт ждал выплату
 * 11-го числа, то есть в день выплаты его просто не было видно.
 *
 * У СРОЧНОГО вклада период отсчитывается от даты открытия — там это годовщина
 * размещения, а не календарь.
 */
export function payoutBoundaryDates(
  asset: Asset,
  instrument: FinancialInstrument,
  untilIso: string,
): string[] {
  const payout = asset.payoutPeriod ?? instrument.payoutPeriod;
  const step = payout ? PAYOUT_STEP_MONTHS[payout] : undefined;
  if (!step) return [];
  const open = parseLocal(asset.openDate);
  const out: string[] = [];
  // Бессрочный платит первого числа. Срочный — в день открытия, а если в месяце
  // такого нет, в последний его день: каждую дату считаем от ОТКРЫТИЯ, иначе
  // после короткого месяца 31-е навсегда сползает на первые числа.
  const day = instrument.behavior === 'perpetual' ? 1 : open.getDate();
  for (let k = 1; k <= 2000; k++) {
    const first = new Date(open.getFullYear(), open.getMonth() + step * k, 1);
    const iso = isoOf(new Date(first.getFullYear(), first.getMonth(), Math.min(day, daysInMonth(first))));
    if (iso > untilIso) break;
    out.push(iso);
  }
  return out;
}

/**
 * Даты выплат и решение по каждой — до последней нужной даты.
 *
 * Капитализация сюда не попадает: там проценты и так сворачиваются в тело на
 * границах периодов, выбора нет.
 *
 * И только БЕССРОЧНЫЕ активы: у накопительного счёта банк причисляет проценты
 * к тому же счёту, поэтому «оставить» — это реальный выбор и разумное
 * умолчание. У срочного вклада выплата уходит на другой счёт или карту, там
 * оставлять нечего — поведение остаётся прежним.
 */
function buildRealisations(
  asset: Asset,
  instrument: FinancialInstrument,
  mode: CapitalizationMode,
  untilIso: string,
): Realisation[] {
  if (mode === 'capitalize') {
    const period = asset.payoutPeriod ?? instrument.payoutPeriod ?? 'monthly';
    const end = asset.endDate && asset.endDate < untilIso ? asset.endDate : untilIso;
    const dates = payoutBoundaryDates({ ...asset, payoutPeriod: period }, instrument, end);
    if (period === 'daily') {
      // Границы ежедневной капитализации — последовательные индексы дней.
      const last = dayIndex(end);
      const daily: Realisation[] = [];
      for (let idx = dayIndex(asset.openDate) + 1; idx <= last; idx++) daily.push({ idx, action: 'skip' });
      return daily;
    }
    if (asset.endDate && end === asset.endDate && !dates.includes(end)) dates.push(end);
    return dates.map(date => ({ idx: dayIndex(date), action: 'skip' }));
  }
  if (instrument.behavior !== 'perpetual') return [];
  const since = asset.payoutsSince;
  const byDate = new Map((asset.payouts ?? []).map((p) => [p.date, p]));
  // Прошедшие исправления нужны движку и ПОСЛЕ последней запрошенной даты (см.
  // walkAccrualAt), а с ними и выплаты до них: лишние точки проход пропустит сам.
  const today = isoOf(new Date());
  const horizon = (asset.balanceAdjustments ?? []).reduce(
    (max, a) => (a.isCorrection && a.date <= today && a.date > max ? a.date : max), untilIso);
  return payoutBoundaryDates(asset, instrument, horizon)
    .map((iso) => ({ iso, idx: dayIndex(iso) }))
    .map(({ iso, idx }) => {
      const active = !since || iso >= since;
      const rec = active ? byDate.get(iso) : undefined;
      return { idx, action: active ? rec?.action ?? 'keep' : 'skip', amount: rec?.amount, withheld: rec?.withheld } as Realisation;
    });
}

interface WalkState {
  capitalTax: number;
  principal: number;
  balanceNow: number;
  accrued: number;
  realised: number;
  earnedInBody: number;
  /** Сколько процентов сейчас лежит на счёте и может быть выведено «процентами». */
  interestOnAccount: number;
}

function walkAccrualAt(
  balance: BalancePoint[],
  rates: RatePoint[],
  mode: CapitalizationMode,
  payout: PayoutPeriod | undefined,
  samples: number[],
  tier?: RateTier,
  realisations: Realisation[] = [],
  /** День, после которого деньги лежат без дохода (см. accrualStop). */
  stopIdx = Infinity,
  withholding?: (idx: number, gross: number) => number,
): WalkState[] {
  const lastIdx = samples[samples.length - 1];
  const bal = balance.map((p) => ({ idx: dayIndex(p.date), amount: p.amount, isCorrection: p.isCorrection, kind: p.kind }));
  const rts = rates.map((p) => ({ idx: dayIndex(p.date), rate: p.rate }));

  // Операций за день может быть несколько: «вывел всё и положил обратно 3 млн»
  // — нормальный сценарий. Раньше точка баланса на день была одна (Map по дню),
  // и вторая операция молча затирала первую. Теперь все точки дня проводятся
  // по порядку ввода (balanceTimeline сортирует стабильно).
  const pointsAt = new Map<number, typeof bal>();
  for (const p of bal) {
    const list = pointsAt.get(p.idx);
    if (list) list.push(p);
    else pointsAt.set(p.idx, [p]);
  }

  const openIdx = bal[0].idx;
  const boundarySet = new Set(mode === 'capitalize' ? realisations.map(r => r.idx) : []);
  const realisationAt = new Map((mode === 'capitalize' ? [] : realisations).map(r => [r.idx, r]));
  const checkpoints = [
    ...new Set([
      ...bal.map((p) => p.idx), ...rts.map((p) => p.idx), ...boundarySet, ...samples,
      ...realisations.map((r) => r.idx),
    ]),
  ].sort((a, b) => a - b);

  let principal = bal[0].amount;
  let pending = 0; // накоплено внутри текущего периода капитализации, ещё не в теле
  let accrued = 0;
  let realised = 0;         // выплаты, по которым решение уже принято
  let capitalTax = 0;
  let earnedInBody = 0;     // проценты, осевшие в самом теле (капитализация или «оставить»)
  let boundaryAccrued = 0;  // уровень дохода на прошлой границе периода выплат
  // Проценты, которые банк уже выплатил НА СЧЁТ, но решение по ним не принято
  // (границы до включения правила выплат). Они лежат на счёте рядом с телом, и
  // снятие «процентами» забирает в первую очередь их.
  let paidOnAccount = 0;
  // При ежедневной выплате без капитализации на счёт уходит всё начисленное
  // сразу — отдельных границ там нет, и «выплачено» равно «начислено».
  const paidDaily = mode !== 'capitalize' && payout === 'daily';
  const paidPool = () =>
    mode === 'capitalize' ? 0 : paidDaily ? Math.max(0, accrued - realised) : paidOnAccount;

  // Исправления остатка без капитализации (см. шапку про isCorrection).
  // День → последнее из исправлений, с которых он начинается.
  const factAt = new Map<number, number>();
  if (mode !== 'capitalize') {
    const todayIdx = dayIndex(new Date());
    for (const [idx, list] of pointsAt) {
      const n = list.findIndex((p) => !p.isCorrection);
      const lead = n < 0 ? list.length : n;
      if (lead > 0 && idx <= todayIdx) factAt.set(idx, list[lead - 1].amount);
    }
  }
  const stops = factAt.size > 0
    ? [...new Set([...pointsAt.keys(), ...realisationAt.keys()])].sort((a, b) => a - b)
    : [];
  /** Отрезок, доход которого известен по факту: день исправления, доход в день и
   *  выплата в кошелёк в тот же день (в остатке банка её уже нет). */
  let fact: { idx: number; perDay: number; walletOut?: number } | undefined;
  /** Доход по формуле за [from, to) при неизменном теле — с учётом смен ставки. */
  const formulaIncome = (from: number, to: number) => {
    let sum = 0;
    const cuts = [from, ...rts.map((p) => p.idx).filter((d) => d > from && d < to), to];
    for (let k = 1; k < cuts.length; k++) {
      sum += annualYield(principal, rateAtIdx(rts, cuts[k - 1]), tier) * yearShare(cuts[k - 1], cuts[k] - cuts[k - 1]);
    }
    return sum;
  };
  const planFact = (from: number) => {
    const idx = stops.find((d) => d > from);
    const target = idx !== undefined ? factAt.get(idx) : undefined;
    const earningDays = idx !== undefined ? Math.min(idx, stopIdx) - from : 0;
    if (idx === undefined || target === undefined || earningDays <= 0) return undefined;
    const real = realisationAt.get(idx);
    const walletOut = real?.action === 'wallet'
      ? real.amount ?? Math.max(0, accrued - boundaryAccrued + formulaIncome(from, from + earningDays))
      : undefined;
    const income = target + (walletOut ?? 0) - (principal + accrued - realised);
    return { idx, perDay: income / earningDays, walletOut };
  };

  const out: WalkState[] = [];
  let sampleAt = 0;
  const flushSamples = (upTo: number) => {
    while (sampleAt < samples.length && samples[sampleAt] <= upTo) {
      out.push({
        principal,
        capitalTax,
        balanceNow: principal + pending,
        accrued,
        realised,
        // Ещё не причисленное — тоже проценты, а не свои деньги.
        earnedInBody: earnedInBody + pending,
        interestOnAccount: paidPool() + earnedInBody + pending,
      });
      sampleAt++;
    }
  };

  for (let i = 0; i < checkpoints.length; i++) {
    const date = checkpoints[i];
    if (date > lastIdx) continue; // граница ещё не наступила — не учитываем вовсе
    // Выплата: накопленное с прошлой выплаты либо ложится в тело («оставить»),
    // либо уходит из актива («в кошелёк»). В обоих случаях оно перестаёт
    // висеть сверху — иначе currentValue посчитает эти деньги дважды.
    //
    // Выплата идёт РАНЬШЕ операции того же дня: банк зачисляет проценты утром,
    // и снятие в день выплаты видит их уже на счёте. Иначе вывод ровно
    // выплаченных процентов 1-го числа не нашёл бы, откуда их взять.
    const real = realisationAt.get(date);
    if (real) {
      const planned = fact?.idx === date ? fact.walletOut : undefined;
      const amount = planned ?? real.amount ?? Math.max(0, accrued - boundaryAccrued);
      boundaryAccrued = accrued;
      if (real.action === 'skip') {
        paidOnAccount += amount;
      } else {
        realised += amount;
        const estimated = withholding?.(date, amount) ?? 0;
        if (real.action === 'keep') {
          const net = amount - (real.withheld ?? estimated);
          principal += net;
          earnedInBody += net;
        }
      }
    }
    let opensDay = true; // до сих пор в этот день были только исправления
    for (const point of pointsAt.get(date) ?? []) {
      const explicitAmount = point.amount;
      if (point.isCorrection && mode !== 'capitalize') {
        // Разница с моделью — доход, только если исправление открывает день. После
        // другой операции того же дня процентам взяться неоткуда: это её уточнение.
        const diff = explicitAmount - (principal + accrued - realised);
        const invested = principal - earnedInBody + (opensDay ? 0 : diff);
        if (opensDay) accrued += diff;
        realised = accrued;
        boundaryAccrued = accrued;
        paidOnAccount = 0;
        principal = explicitAmount;
        earnedInBody = explicitAmount - invested;
        continue;
      }
      opensDay = false;
      const delta = principal + pending - explicitAmount;
      if (point.kind === 'interest' && delta > 0) {
        // Вывод процентов: тело не трогаем. Сначала забираем выплаченное на
        // счёт (оно не в теле), остаток — из процентов, осевших в теле.
        // Тот же допуск, что в guessWithdrawalKind: банк и модель расходятся на
        // копейки, и вывод ровно выплаченного не должен оставлять в теле
        // «−0,38 ₽» — тело 999 999,62 вместо миллиона читается как поломка.
        const pool = paidPool();
        const fromPaid = mode === 'capitalize' ? 0 : delta <= pool * 1.01 + 1 ? delta : pool;
        if (!paidDaily) paidOnAccount = Math.max(0, paidOnAccount - fromPaid);
        realised += fromPaid;
        const rest = delta - fromPaid;
        earnedInBody = Math.max(0, earnedInBody + pending - rest);
        principal = explicitAmount + fromPaid;
      } else {
        // Новый остаток включает и не свёрнутые в тело проценты — их и помечаем.
        principal = explicitAmount;
        earnedInBody += pending;
      }
      pending = 0;
    }
    // Состояние на саму точку фиксируем ДО начисления за следующий отрезок:
    // на дату X доход накоплен по X, а не по X включительно вперёд.
    flushSamples(date);

    // Дат раньше открытия бывает много (график портфеля начинается с самого
    // первого актива) — за эти дни проценты не идут.
    if (date < openIdx) continue;
    const daysToLast = lastIdx - date;
    if (daysToLast <= 0) continue; // граница ровно на последней выборке — сегмент нулевой длины
    const next = checkpoints[i + 1];
    const daysToNext = next !== undefined ? next - date : Infinity;
    const segmentDays = Math.min(daysToLast, daysToNext);
    if (segmentDays <= 0) continue;
    const segmentEndsAtNext = segmentDays === daysToNext && next !== undefined;

    if (mode !== 'capitalize') {
      if (factAt.size > 0 && (!fact || date >= fact.idx)) fact = planFact(date);
      const earningDays = Math.min(segmentDays, stopIdx - date);
      if (earningDays <= 0) continue;
      accrued += fact
        ? fact.perDay * earningDays
        : annualYield(principal, rateAtIdx(rts, date), tier) * yearShare(date, earningDays);
      continue;
    }

    // Отрезок упирается ровно в следующую точку-ИСПРАВЛЕНИЕ (не в «сейчас» раньше
    // срока) — заменяем модельный доход на фактическую разницу тела.
    // Исправление — только если оно ПЕРВАЯ операция того дня: оно описывает
    // остаток на начало дня, а следующие операции дня идут уже от него.
    const nextFirst = next !== undefined ? pointsAt.get(next)?.[0] : undefined;
    const nextAmount = nextFirst?.amount;
    if (nextAmount !== undefined && segmentEndsAtNext && nextFirst?.isCorrection) {
      accrued += nextAmount - (principal + pending);
      earnedInBody += nextAmount - principal;
      principal = nextAmount;
      pending = 0;
      continue;
    }

    // Срок вышел — деньги лежат, проценты больше не идут.
    if (date >= stopIdx) continue;
    const growth = annualYield(principal, rateAtIdx(rts, date), tier) * yearShare(date, segmentDays);
    pending += growth;
    accrued += growth;
    // Отрезок ровно упирается в границу периода капитализации — сворачиваем.
    if (segmentEndsAtNext && boundarySet.has(next)) {
      const held = withholding?.(next, pending) ?? 0;
      capitalTax += held;
      const net = pending - held;
      principal += net;
      earnedInBody += net;
      pending = 0;
    }
  }

  flushSamples(lastIdx);
  return out;
}

// Отдельный накопитель на каждый проход. Ставка применяется к валовой
// выплате, НДФЛ уменьшает только тело следующего периода.
const isoDays = new Map<number, string>();
function calendarDay(idx: number): string {
  const cached = isoDays.get(idx);
  if (cached) return cached;
  const iso = new Date(idx * 86400000).toISOString().slice(0, 10);
  if (isoDays.size >= 20000) isoDays.clear();
  isoDays.set(idx, iso);
  return iso;
}

function capTax(asset: Asset, instrument: FinancialInstrument, limits?: Record<number, number>, plan?: CapPlan) {
  const paid = new Map<number, number>();
  // Ставки и история неизменны в течение одного прохода по договору.
  const annualLimits = new Map<number, number>();
  const exemptions = new Map<number, boolean>();
  return (idx: number, gross: number) => {
    const date = calendarDay(idx);
    const year = Number(date.slice(0, 4));
    if (!isAgentYear(year) || gross <= 0) return 0;
    if (isPlatformTaxed(asset, instrument, year)) return gross * FLAT_RATE / 100;
    if (!exemptions.has(year)) exemptions.set(year, exemptDeposit(asset, instrument, year));
    if (exemptions.get(year)) return 0;
    const cut = plan?.[year];
    if (cut) return gross * (date < cut.day ? 0 : date === cut.day ? cut.fraction : 1) * FLAT_RATE / 100;
    if (asset.currency !== 'RUB' && limits?.[year] === undefined) return 0;
    const before = paid.get(year) ?? 0;
    paid.set(year, before + gross);
    let limit = limits?.[year] ?? annualLimits.get(year);
    if (limit === undefined) {
      limit = taxFreeLimitForYear(KEY_RATE_HISTORY, year);
      annualLimits.set(year, limit);
    }
    return bankWithheld(year, before + gross, limit) - bankWithheld(year, before, limit);
  };
}

function walkAccrual(
  balance: BalancePoint[],
  rates: RatePoint[],
  mode: CapitalizationMode,
  payout: PayoutPeriod | undefined,
  now: string | Date,
  tier?: RateTier,
  realisations: Realisation[] = [],
  stopIdx?: number,
  withholding?: (idx: number, gross: number) => number,
): WalkState {
  return walkAccrualAt(balance, rates, mode, payout, [dayIndex(now)], tier, realisations, stopIdx, withholding)[0];
}

/**
 * Срок вышел — деньги лежат, при любом режиме. Тело и доход берём из ОДНОГО
 * прохода, который сам останавливается на дате окончания. Раньше на неё обрезали
 * только доход, и вклад с капитализацией рос телом, пока его не закроют.
 */
function accrualStop(asset: Asset): number | undefined {
  return asset.endDate ? dayIndex(asset.endDate) : undefined;
}

/** Точка истории актива: то же, что даёт calculate, но только «деньги». */
export interface AccrualPoint {
  balanceNow: number;
  accrued: number;
  currentValue: number;
  /** Доход за день на эту дату. До открытия и со дня окончания — 0, как и в calculate. */
  incomePerDay: number;
}

/**
 * Значения актива СРАЗУ на список дат (по возрастанию) — за один проход
 * вместо вызова calculate на каждую дату.
 *
 * Считает ровно то же, что calculate: у срочного актива начисление
 * останавливается на дате окончания, у бессрочного идёт дальше; currentValue
 * при капитализации это тело, без неё — тело плюс начисленное рядом.
 *
 * Даты РАНЬШЕ открытия допустимы и дают нулевой доход с телом на открытии —
 * вызывающий код такие дни обычно отбрасывает сам.
 */
// При ежедневной капитализации каждый день уже является границей движка.
// Сохраняем эти же состояния для графиков и дат выплат. Не интерполируем
// между границами других договоров. Версии активов/инструментов неизменяемы.
const dailyStates = new WeakMap<Asset, Map<string, {
  instrument: FinancialInstrument; rows: WalkState[];
}>>();

export function accrualSeries(
  asset: Asset,
  instrument: FinancialInstrument,
  dates: (string | Date)[],
  plan?: CapPlan,
): AccrualPoint[] {
  if (dates.length === 0) return [];
  const mode: CapitalizationMode = asset.capitalization ?? instrument.capitalization ?? 'none';
  const payout = asset.payoutPeriod ?? instrument.payoutPeriod;
  const timeline = balanceTimeline(asset);
  const rates = rateTimeline(asset);

  const idx = dates.map((d) => dayIndex(d));
  const rateIdx = rates.map((p) => ({ idx: dayIndex(p.date), rate: p.rate }));
  const tier = tierOf(asset);
  const openIdx = dayIndex(asset.openDate);
  const endIdx = accrualStop(asset);
  const last = idx[idx.length - 1];
  const run = (samples: number[]) => walkAccrualAt(timeline, rates, mode, payout, samples, tier,
    buildRealisations(asset, instrument, mode, isoAny(dates[dates.length - 1])),
    endIdx, capTax(asset, instrument, undefined, plan));
  let pts: WalkState[];
  if (mode === 'capitalize' && payout === 'daily' && last - openIdx <= 3653 &&
      idx[0] >= openIdx && (endIdx === undefined || last <= endIdx)) {
    const key = JSON.stringify(plan ?? {});
    let cache = dailyStates.get(asset);
    if (!cache) dailyStates.set(asset, cache = new Map());
    let hit = cache.get(key);
    if (!hit || hit.instrument !== instrument || hit.rows.length <= last - openIdx) {
      const rows = run(Array.from({ length: last - openIdx + 1 }, (_, i) => openIdx + i));
      if (cache.size >= 4 && !hit) cache.clear();
      hit = { instrument, rows };
      cache.set(key, hit);
    }
    const { rows } = hit;
    pts = idx.map(day => rows[day - openIdx]);
  } else {
    pts = run(idx);
  }
  return idx.map((sampleIdx, k) => {
    const { balanceNow, accrued, realised } = pts[k];
    const rate = rateAtIdx(rateIdx, sampleIdx);
    // День окончания уже не работает: последние проценты — за день до него.
    const earning = sampleIdx >= openIdx && (endIdx === undefined || sampleIdx < endIdx);
    return {
      balanceNow,
      accrued,
      // Реализованное больше не висит сверху: оно либо уже в теле, либо ушло
      // в кошелёк. Без вычета эти деньги считались бы дважды.
      currentValue: mode === 'capitalize' ? balanceNow : balanceNow + accrued - realised,
      incomePerDay: earning ? annualYield(pts[k].principal, rate, tier) / daysInYear(dates[k]) : 0,
    };
  });
}

/**
 * «Ровная» сумма — кратная тысяче, без копеек. Так пользователь двигает тело
 * (для визуальной чистоты), а проценты всегда приходят «с хвостом».
 * Полрубля допуска — на плавающую точку в восстановленной из остатков дельте.
 */
export function isRoundSum(x: number): boolean {
  return Math.abs(x - Math.round(x / 1000) * 1000) < 0.5;
}

/**
 * Угадать, что это за снятие. Ровная сумма — тело. С хвостом и не больше
 * процентов на счёте — вывод процентов. С хвостом, но больше процентов —
 * всё равно тело: столько процентов там просто нет.
 *
 * Запас 1% + рубль сверху — модель считает проценты на копейки иначе, чем
 * банк, а выведенная сумма взята из банка.
 */
export function guessWithdrawalKind(delta: number, interestOnAccount: number): 'body' | 'interest' {
  if (delta <= 0 || isRoundSum(delta)) return 'body';
  return delta <= interestOnAccount * 1.01 + 1 ? 'interest' : 'body';
}

/** Состояние актива на дату — с указанным набором операций. */
function stateWith(
  asset: Asset,
  instrument: FinancialInstrument,
  adjustments: BalanceAdjustment[],
  iso: string,
): WalkState {
  const a = { ...asset, balanceAdjustments: adjustments };
  const mode: CapitalizationMode = a.capitalization ?? instrument.capitalization ?? 'none';
  const payout = a.payoutPeriod ?? instrument.payoutPeriod;
  const idx = dayIndex(iso);
  const realisations = buildRealisations(a, instrument, mode, iso);
  return walkAccrualAt(
    balanceTimeline(a), rateTimeline(a), mode, payout, [idx], tierOf(a), realisations, accrualStop(a), capTax(a, instrument),
  )[0];
}

/**
 * Разметить старые операции по счёту: тело или проценты (см. BalanceAdjustment.kind).
 *
 * Тип нельзя просто дописать к записи. Операция хранится НОВЫМ ОСТАТКОМ, а
 * остаток у старой модели после вывода процентов занижен: она вычла проценты из
 * тела. Все более поздние записи посчитаны от этого заниженного тела. Если
 * поменять только смысл одной записи, тело вернётся на место, а следующая
 * операция «съест» разницу обратно.
 *
 * Поэтому каждую запись пересчитываем в новую систему отсчёта: берём движение
 * денег из старой модели (ровно то число, что пользователь видел в истории) и
 * откладываем его от остатка новой модели на ту же дату. Пополнения и снятия
 * сохраняют свою величину, меняется только то, от чего они отложены.
 *
 * Исправления под факт банка не трогаем — это факт остатка, а не движение.
 * Вызывается миграцией один раз: после неё у всех операций тип есть.
 */
export function classifyLegacyWithdrawals(asset: Asset, instrument: FinancialInstrument): Asset {
  const original = asset.balanceAdjustments ?? [];
  if (!original.some((a) => !a.isCorrection && !a.kind)) return asset;
  const sorted = [...original].sort((a, b) => a.date.localeCompare(b.date));
  const done: BalanceAdjustment[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const a = sorted[i];
    if (a.isCorrection || a.kind) {
      done.push(a);
      continue;
    }
    const oldBefore = stateWith(asset, instrument, sorted.slice(0, i), a.date).balanceNow;
    const delta = oldBefore - a.amount; // > 0 — снятие
    const now = stateWith(asset, instrument, done, a.date);
    const kind = guessWithdrawalKind(delta, now.interestOnAccount);
    done.push({ ...a, amount: now.balanceNow - delta, kind });
  }
  return { ...asset, balanceAdjustments: done };
}

/**
 * Правка прошлого не должна менять ДВИЖЕНИЯ денег в операциях, которые её не касались.
 *
 * Операция хранится новым остатком. Вставили пополнение раньше неё, удалили
 * старое, поменяли прошлую ставку или решение по выплате — и остаток, записанный
 * позже, «съедал» разницу: внесённые 100 000 ₽ пропадали. Поэтому у каждой
 * нетронутой операции берём её движение из старой версии актива и откладываем его
 * от остатка новой (тот же приём, что в classifyLegacyWithdrawals).
 *
 * Новые и исправленные операции идут как есть: их остаток посчитан на их же дату.
 * Исправления под факт банка тоже: это остаток, а не движение.
 */
export function keepMovements(
  before: Asset,
  after: Asset,
  instrumentBefore: FinancialInstrument,
  instrumentAfter: FinancialInstrument = instrumentBefore,
): Asset {
  const byDate = (list: BalanceAdjustment[]) => [...list].sort((a, b) => a.date.localeCompare(b.date));
  const next = after.balanceAdjustments ?? [];
  if (next.length === 0) return after;
  const old = byDate(before.balanceAdjustments ?? []);
  const amounts = new Map<string, number>();
  const done: BalanceAdjustment[] = [];
  for (const a of byDate(next)) {
    const at = old.findIndex((o) => o.id === a.id);
    const o = at >= 0 ? old[at] : undefined;
    const untouched = !!o && o.amount === a.amount && o.date === a.date
      && o.kind === a.kind && !o.isCorrection && !a.isCorrection;
    let amount = a.amount;
    if (untouched) {
      const was = stateWith(before, instrumentBefore, old.slice(0, at), a.date).balanceNow;
      const now = stateWith(after, instrumentAfter, done, a.date).balanceNow;
      // Ничего не сдвинулось — запись не трогаем, чтобы не копить погрешность.
      if (Math.abs(now - was) > 1e-6) amount = now + (a.amount - was);
    }
    amounts.set(a.id, amount);
    done.push(amount === a.amount ? a : { ...a, amount });
  }
  if (next.every((a) => amounts.get(a.id) === a.amount)) return after;
  return { ...after, balanceAdjustments: next.map((a) => ({ ...a, amount: amounts.get(a.id) ?? a.amount })) };
}

/**
 * Сколько процентов ВЫПЛАЧЕНО (капитализировано) к каждой дате — выплатами,
 * датированными СТРОГО раньше неё. Налоговая база по НК — по дате выплаты, а не
 * начисления: проценты за 31 декабря, выплаченные 1 января, — доход нового года;
 * у вклада с выплатой в конце срока весь доход — в год окончания.
 *
 * График выплат:
 *  - ежедневно — выплата d покрывает предыдущий день: выплачено к d = accrued(d − 1);
 *  - помесячно/поквартально/… — на границах payoutBoundaryDates: к d выплачено
 *    accrued последней границы раньше d;
 *  - окончание срока и закрытие (`closedAt`) — последняя выплата: всё начисленное;
 *  - бессрочный без графика выплат — считаем по начислению (выплату не знаем).
 *
 * Окно [from, to) по этой функции: paid(to) − paid(from). Для года — [1 янв, 1 янв
 * следующего), выплата 1 января уходит в новый год. Один проход accrualSeries.
 */
export function paidIncomeSeries(
  asset: Asset,
  instrument: FinancialInstrument,
  dates: (string | Date)[],
  closedAt?: string | Date,
  plan?: CapPlan,
): number[] {
  if (dates.length === 0) return [];
  const isos = dates.map(isoAny);
  const open = asset.openDate;
  const payout = asset.payoutPeriod ?? instrument.payoutPeriod ??
    ((asset.capitalization ?? instrument.capitalization) === 'capitalize' ? 'monthly' : undefined);
  const isTerm = instrument.behavior === 'term' && !!asset.endDate;
  const closedIso = closedAt ? isoAny(closedAt) : undefined;
  let finalIso = isTerm ? asset.endDate : undefined;
  if (closedIso && (!finalIso || closedIso < finalIso)) finalIso = closedIso;

  const maxIso = isos.reduce((m, x) => (x > m ? x : m), open);
  const step = payout ? PAYOUT_STEP_MONTHS[payout] : undefined;
  const boundaries = step
    ? payoutBoundaryDates(asset, instrument, finalIso && finalIso < maxIso ? finalIso : maxIso)
    : [];

  // До какой даты начисленное уже выплачено к дате d.
  const paidThrough = (d: string): string => {
    if (d <= open) return open;
    if (finalIso && d > finalIso) return finalIso;
    if (payout === 'daily') {
      const prev = addDays(d, -1);
      return prev > open ? prev : open;
    }
    if (step) {
      let last = open;
      for (const b of boundaries) {
        if (b < d) last = b;
        else break;
      }
      return last;
    }
    // Без графика: срочный платит только в конце, бессрочный — по начислению.
    return isTerm ? open : d;
  };

  const through = isos.map(paidThrough);
  const uniq = Array.from(new Set(through)).sort();
  const byIso = new Map<string, number>();
  accrualSeries(asset, instrument, uniq, plan).forEach((pt, k) => byIso.set(uniq[k], pt.accrued));
  return through.map((t) => (t === open ? 0 : byIso.get(t) ?? 0));
}

/**
 * Проценты срочного вклада, ушедшие на карту ДО дня окончания (выплаты по графику,
 * без капитализации). Движок держит их рядом с телом, поэтому из стоимости на
 * дату окончания их надо вычесть, чтобы получить сумму последнего дня.
 */
export function paidOutBeforeEnd(asset: Asset, instrument: FinancialInstrument): number {
  const mode = asset.capitalization ?? instrument.capitalization ?? 'none';
  const end = asset.endDate;
  if (mode === 'capitalize' || instrument.behavior !== 'term' || !end) return 0;
  const payout = asset.payoutPeriod ?? instrument.payoutPeriod;
  const eve = addDays(end, -1);
  const last = payout === 'daily' ? eve : payoutBoundaryDates(asset, instrument, eve).at(-1);
  if (!last || last <= asset.openDate) return 0;
  // Исправление после той выплаты — уже весь остаток в банке, вычитать нечего.
  if (asset.balanceAdjustments?.some((a) => a.isCorrection && a.date > last && a.date <= end)) return 0;
  const [atLast, atEnd] = accrualSeries(asset, instrument, [last, end]);
  // Часть могли уже забрать «выводом процентов» — тогда рядом с телом лежит меньше.
  return Math.max(0, Math.min(atLast.currentValue - atLast.balanceNow, atEnd.currentValue - atEnd.balanceNow));
}

/**
 * Разбивка срочного актива по календарным годам ВЫПЛАТ — см. YearSegment.
 *
 * Доход года — проценты, выплаченные в этом году (paidIncomeSeries), а не
 * начисленные: у вклада с выплатой в конце весь доход в году окончания, у
 * ежедневной выплаты проценты за 31.12 уходят в новый год. `dates.to` — дата
 * последней выплаты (окончание), ВКЛЮЧИТЕЛЬНО: выплата в этот день — доход её года.
 *
 * Отдаёт и годы с нулевой выплатой: вызывающий решает, показывать ли их.
 */
export function yearSegments(
  asset: Asset,
  instrument: FinancialInstrument,
  dates: { from: string | Date; to: string | Date },
  /** «Сегодня» для флагов past/current — тот же момент, от которого считает вызывающий. */
  now: string | Date = new Date(),
  plan?: CapPlan,
): YearSegment[] {
  const from = isoAny(dates.from);
  const last = isoAny(dates.to);
  if (!from || !last || from >= last) return [];

  const fromYear = parseInt(from.slice(0, 4), 10);
  const toYear = parseInt(last.slice(0, 4), 10);
  if (!Number.isFinite(fromYear) || !Number.isFinite(toYear)) return [];

  // Окна [from, to): конец — 1 января следующего года, у последнего — день
  // после последней выплаты. Так окна стыкуются без общих/потерянных суток.
  const lastExclusive = addDays(last, 1);
  const bounds: { year: number; from: string; to: string }[] = [];
  for (let y = fromYear; y <= toYear; y++) {
    const segFrom = y === fromYear ? from : `${y}-01-01`;
    const segTo = y === toYear ? lastExclusive : `${y + 1}-01-01`;
    if (segFrom < segTo) bounds.push({ year: y, from: segFrom, to: segTo });
  }

  const isoDates = Array.from(new Set(bounds.flatMap((b) => [b.from, b.to])));
  const paid = paidIncomeSeries(asset, instrument, isoDates, undefined, plan);
  const byIso = new Map<string, number>();
  isoDates.forEach((d, k) => byIso.set(d, paid[k]));

  const thisYear = parseInt(isoAny(now).slice(0, 4), 10);
  return bounds.map((b) => ({
    year: b.year,
    from: b.from,
    to: b.to,
    income: Math.max(0, (byIso.get(b.to) ?? 0) - (byIso.get(b.from) ?? 0)),
    past: b.year < thisYear,
    current: b.year === thisYear,
  }));
}

/**
 * Оценка налога актива за год с 2027-го: сверх остатка лимита по ставке ступени.
 * Точный налог года (все банки, ступени, доплата) — taxCurve в state/taxYear.ts.
 */
function agentTax(
  income: number,
  year: number,
  params: CalcParams,
  asset: Asset,
  instrument: FinancialInstrument,
  limitUsed: number,
  ctx: TaxYearsContext,
): number {
  if (isPlatformTaxed(asset, instrument, year)) return (Math.max(0, income) * FLAT_RATE) / 100;
  if (exemptDeposit(asset, instrument, year)) return 0;
  const limit = ctx.limitForYear?.[year] ?? (1_000_000 * params.keyRate) / 100;
  const rate = ctx.rateForYear?.[year] ?? FLAT_RATE;
  return (Math.max(0, income - Math.max(0, limit - limitUsed)) * rate) / 100;
}

/**
 * Налог одного годового сегмента. Лимит года: из контекста, иначе текущий год —
 * `params.taxFreeLimit`, будущий — 1 млн × текущая ключевая (оценка, помечается
 * `limitByCurrentRate`). Ручной лимит (`taxFreeLimitManual`) — только текущего
 * года; с 2027 года ручных ставки и лимита нет, см. agentTax.
 * Годы полного освобождения процентов по вкладам (2021–2022) — без налога.
 */
function withSegmentTax(
  seg: YearSegment,
  params: CalcParams,
  asset: Asset,
  instrument: FinancialInstrument,
  nowIso: string,
  limitAlreadyUsed: number,
  ctx: TaxYearsContext,
): YearSegment {
  const nowYear = parseInt(nowIso.slice(0, 4), 10);
  const future = seg.year > nowYear;
  if (!asset.taxWithheldByBank && DEPOSIT_TAX_EXEMPT_YEARS.has(seg.year)) {
    return { ...seg, tax: 0, limitByCurrentRate: false };
  }
  const fromCtx = ctx.limitForYear?.[seg.year];
  if (isAgentYear(seg.year)) {
    const used = ctx.limitUsedByYear?.[seg.year] ?? (seg.year === nowYear ? limitAlreadyUsed : 0);
    return {
      ...seg,
      tax: agentTax(seg.income, seg.year, params, asset, instrument, used, ctx),
      limitByCurrentRate: ctx.estimatedYears?.includes(seg.year) ?? (future && fromCtx === undefined),
    };
  }
  const limit = params.taxFreeLimitManual && seg.year === nowYear
    ? params.taxFreeLimit
    : fromCtx ?? (future ? (1_000_000 * params.keyRate) / 100 : params.taxFreeLimit);
  const used = ctx.limitUsedByYear?.[seg.year] ?? (seg.year === nowYear ? limitAlreadyUsed : 0);
  const tax = calcAssetTax(seg.income, { ...params, taxFreeLimit: limit }, used, asset.taxWithheldByBank);
  return { ...seg, tax, limitByCurrentRate: future && !params.taxFreeLimitManual && fromCtx === undefined };
}

/**
 * Главная функция движка. Возвращает производные значения для актива.
 * `now` — текущий момент (по умолчанию устройство).
 */
export function calculate(
  asset: Asset,
  instrument: FinancialInstrument,
  params: CalcParams,
  now: string | Date = new Date(),
  /** сколько необлагаемого лимита уже занято другими активами портфеля (см. buildAssetViews) */
  limitAlreadyUsed = 0,
  /** лимиты по годам — для срочного, срок которого выходит за год (см. TaxYearsContext) */
  taxYears: TaxYearsContext = {},
): DerivedValues {
  const mode: CapitalizationMode =
    asset.capitalization ?? instrument.capitalization ?? 'none';
  const payout = asset.payoutPeriod ?? instrument.payoutPeriod;
  const timeline = balanceTimeline(asset);
  const rates = rateTimeline(asset);
  // Ставка «на сейчас» — из истории изменений, а не открытия: банк мог поменять
  // ставку на счёте, дальнейший прогноз должен идти уже по актуальной.
  const currentRate = rateAt(rates, now);

  const tier = tierOf(asset);
  const realisations = buildRealisations(asset, instrument, mode, isoAny(now));
  const stopIdx = accrualStop(asset);
  const { balanceNow, principal, accrued: accruedToNow, realised, earnedInBody } =
    walkAccrual(timeline, rates, mode, payout, now, tier, realisations, stopIdx, capTax(asset, instrument, taxYears.limitForYear, taxYears.capPlan));
  const invested = balanceNow - earnedInBody;
  // Актив, который ещё не открылся, НЕ приносит дохода. Без этой проверки
  // опечатка в дате открытия (или запись «на будущее») молча добавляла в
  // «Сегодня принесёт» доход по несуществующему вкладу — при том, что
  // incomeRunRateOn такие активы пропускает, и «сегодня» со «средним»
  // начинали считаться по разным наборам активов.
  const started = diffDays(asset.openDate, now) >= 0;
  // Срок вышел — деньги ЛЕЖАТ. Накопленное замирает на дате окончания (см.
  // accrualNow ниже), а дневной доход раньше продолжал капать как ни в чём не
  // бывало: вклад, закончившийся месяц назад, исправно добавлял себя в
  // «Сегодня принесёт». Это та же дыра, что и с ещё не открытым активом,
  // только на другом конце жизни.
  const ended = asset.endDate !== undefined && diffDays(now, asset.endDate) <= 0;
  const earning = started && !ended;
  const incomePerDay = earning ? annualYield(principal, currentRate, tier) / daysInYear(now) : 0;
  // Прогноз вперёд (месяц/год) — от ТЕКУЩЕГО баланса, а не от суммы открытия:
  // при капитализации проценты уже легли на баланс и сами приносят доход.
  const annualRunRate = earning ? annualYield(principal, currentRate, tier) : 0;
  // Месяц — по факту дней в ТЕКУЩЕМ календарном месяце (как считают банки:
  // прогноз «за июль» = дневной доход × 31, а не среднемесячное /12).
  const incomePerMonth = incomePerDay * daysInMonth(now);
  const premiumToKeyRate = currentRate - params.keyRate;

  // Налог на месяц: считаем эффективную (после общего лимита) годовую ставку
  // налога и переносим её на месячный доход — та же логика, что и «доход».
  const taxNowYear = parseInt(isoAny(now).slice(0, 4), 10);
  const taxNow = (income: number) => (isAgentYear(taxNowYear)
    ? agentTax(income, taxNowYear, params, asset, instrument, limitAlreadyUsed, taxYears)
    : calcAssetTax(income, params, limitAlreadyUsed, asset.taxWithheldByBank));
  const annualTax = taxNow(annualRunRate);
  const effectiveTaxRate = annualRunRate > 0 ? annualTax / annualRunRate : 0;
  const monthlyTax = incomePerMonth * effectiveTaxRate;
  const monthlyNet = incomePerMonth - monthlyTax;

  if (instrument.behavior === 'term' && asset.endDate) {
    const termDays = Math.max(0, diffDays(asset.openDate, asset.endDate));
    const elapsedDays = clamp(diffDays(asset.openDate, now), 0, termDays);
    const daysRemaining = Math.max(0, diffDays(now, asset.endDate));
    const termProgress = termDays > 0 ? elapsedDays / termDays : 0;

    // Весь срок — тем же проходом, что и «сейчас», только на дату окончания:
    // он знает про пополнения, смены ставки и капитализацию.
    const atEnd = walkAccrual(
      timeline, rates, mode, payout, asset.endDate, tier,
      buildRealisations(asset, instrument, mode, asset.endDate), stopIdx, capTax(asset, instrument, taxYears.limitForYear, taxYears.capPlan),
    );
    const earnedSoFar = accruedToNow;
    // После срока доход меняет только исправление остатка — оно уже в accruedToNow.
    const incomeTotalTerm = diffDays(asset.endDate, now) >= 0 ? earnedSoFar : atEnd.accrued;
    const maturityValue = (mode === 'capitalize' ? atEnd.balanceNow : atEnd.balanceNow + atEnd.accrued - atEnd.realised)
      + (incomeTotalTerm - atEnd.accrued);
    // Налог — по годам ВЫПЛАТ, у каждого года свой доход и свой лимит. Если все
    // выплаты (включая финальную в день окончания) в одном году — быстрый путь
    // без лишнего прохода accrualSeries: calculate зовут и в циклах (календарь).
    const nowYear = parseInt(isoAny(now).slice(0, 4), 10);
    const openYear = parseInt(asset.openDate.slice(0, 4), 10);
    const endYear = parseInt(asset.endDate.slice(0, 4), 10);
    const taxed = endYear > openYear
      ? yearSegments(asset, instrument, { from: asset.openDate, to: asset.endDate }, now, taxYears.capPlan)
          .map((seg) => withSegmentTax(seg, params, asset, instrument, isoAny(now), limitAlreadyUsed, taxYears))
      : [withSegmentTax(
          {
            year: openYear, from: asset.openDate, to: addDays(asset.endDate, 1),
            income: incomeTotalTerm,
            past: openYear < nowYear,
            current: openYear === nowYear,
          },
          params, asset, instrument, isoAny(now), limitAlreadyUsed, taxYears,
        )];
    // Карточке разбивка нужна, только если выплаты реально в разных годах.
    const paidYears = taxed.filter((seg) => seg.income > 0);
    const yearSegmentsOut = paidYears.length > 1 ? paidYears : undefined;
    const remainingToEarn = Math.max(0, incomeTotalTerm - earnedSoFar);

    const tax = taxed.reduce((sum, seg) => sum + (seg.tax ?? 0), 0);
    // Налог «на месяц» у вклада через год — по средней эффективной ставке срока:
    // доход месяца облагается в год ВЫПЛАТЫ, а не в текущем, и лимит текущего
    // года к нему может не иметь отношения. В пределах года — как раньше.
    const paidTotal = taxed.reduce((sum, seg) => sum + seg.income, 0);
    const termMonthlyTax = endYear > openYear
      ? (paidTotal > 0 ? incomePerMonth * (tax / paidTotal) : 0)
      : monthlyTax;
    const net = incomeTotalTerm - tax;
    const finalAmount = maturityValue - Math.max(0, tax - atEnd.capitalTax);

    return {
      balanceNow,
      // При капитализации начисленное уже в теле; при простом % — лежит рядом.
      // Реализованные выплаты вычитаем: они уже либо в теле, либо в кошельке.
      currentValue: mode === 'capitalize' ? balanceNow : balanceNow + earnedSoFar - realised,
      invested,
      incomePerDay,
      incomePerMonth,
      incomeTotalTerm,
      maturityValue,
      accrued: earnedSoFar,
      tax,
      net,
      monthlyTax: termMonthlyTax,
      monthlyNet: incomePerMonth - termMonthlyTax,
      finalAmount,
      earnedSoFar,
      remainingToEarn,
      daysRemaining,
      termProgress,
      currentRate,
      premiumToKeyRate,
      yearSegments: yearSegmentsOut,
    };
  }

  // Бессрочный (накопительный счёт): нет срока/прогресса. Тот же `now`, что и
  // для balanceNow выше — accrued уже посчитан в том же проходе, второй раз не считаем.
  const earnedSoFar = accruedToNow;
  const tax = taxNow(earnedSoFar);
  const net = earnedSoFar - tax;

  return {
    balanceNow,
    // При капитализации начисленное уже в теле; при простом % — лежит рядом.
    currentValue: mode === 'capitalize' ? balanceNow : balanceNow + earnedSoFar - realised,
    invested,
    incomePerDay,
    incomePerMonth,
    accrued: earnedSoFar,
    tax,
    net,
    monthlyTax,
    monthlyNet,
    earnedSoFar,
    currentRate,
    premiumToKeyRate,
    // Прогноз «если ничего не менять»
    forecastNextMonth: incomePerMonth,
    forecastNextYear: annualRunRate,
  };
}
