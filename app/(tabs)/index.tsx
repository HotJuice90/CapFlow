import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Dimensions,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import { MaterialCommunityIcons, MaterialIcons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  cancelAnimation,
  Easing as ReanimatedEasing,
  Extrapolation,
  interpolate,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import { ScreenBackground } from '@/components/ScreenBackground';
import { HeroField } from '@/components/hero/HeroField';
import { heroState } from '@/components/hero/heroState';
import { IisCard } from '@/components/IisCard';
import { Card } from '@/components/Card';
import { AssetRow, rowAmount } from '@/components/AssetRow';
import { OrgLogo } from '@/components/BankLogo';
import { ProgressRing } from '@/components/ProgressRing';
import { ActiveGoalCard, MetricCard } from '@/components/goals/GoalCard';
import { useData } from '@/state/DataContext';
import {
  buildAssetViews,
  portfolioTotals,
  incomeRunRateSeries,
  freeCapitalBalance, iisCapital,
  analyticsSummary,
  liquidity,
  goalsProgress,
  idleCapital,
  nextFocusEvent,
  eventsToday,
  standaloneGoalsProgress,
  type GoalProgress,
  type GoalMetric,
} from '@/state/selectors';
import type { AssetView, Goal } from '@/domain/types';
import { tokens, font, hexToRgba, textRole } from '@/theme';
import { blockText } from '@/theme/blockText';
import { formatMoney, formatPercent, formatRates } from '@/format';
import { taxYear as taxYearOf } from '@/state/taxYear';
import { taxPosition } from '@/state/taxPosition';
import { addDays } from '@/calc/dayCount';
import { formatDateShort, pluralDays } from '@/format/date';
import { tapBuzz, successBuzz } from '@/lib/haptics';
import { limitEta, limitEtaUntil } from '@/lib/taxLimit';
import { openPayoutSheet } from '@/lib/payoutSheet';
import { statusBarVeil, veilForOffset } from '@/lib/statusBarVeil';
import { t } from '@/i18n';

/**
 * Сортировки списка активов.
 *
 * Правило: сортируем ТОЛЬКО по тому, что видно в строке. Иначе порядок выглядит
 * сломанным — так и вышло, когда строка стала показывать заработанное с
 * открытия, а сортировка осталась по доходу за день: «+699» стоял выше
 * «+1 718», хотя по невидимому ключу (349 против 158 в день) всё верно.
 * Доход за день теперь живёт в календаре, поэтому и сортировки по нему тут нет.
 */
type SortKey = 'earned' | 'amount' | 'rate' | 'end' | 'added';
const SORTS: { key: SortKey; label: string }[] = [
  { key: 'earned', label: 'по заработанному' },
  { key: 'amount', label: 'по сумме' },
  { key: 'rate', label: 'по ставке' },
  { key: 'end', label: 'по сроку' },
  { key: 'added', label: 'по добавлению' },
];

/** Сумма — ровно та, что показана в строке (см. AssetRow → rowAmount). */
function investedOf(v: AssetView): number {
  return rowAmount(v);
}

function sortViews(views: AssetView[], key: SortKey): AssetView[] {
  const v = [...views];
  switch (key) {
    case 'earned': return v.sort((a, b) => b.derived.earnedSoFar - a.derived.earnedSoFar);
    // По базовой сумме, а не по asset.amount: с пополнениями/снятиями это
    // разные числа, а сортировать надо по показанному.
    case 'amount': return v.sort((a, b) => investedOf(b) - investedOf(a));
    case 'rate': return v.sort((a, b) => b.derived.currentRate - a.derived.currentRate);
    case 'end': return v.sort((a, b) => (a.derived.daysRemaining ?? Infinity) - (b.derived.daysRemaining ?? Infinity));
    default: return v;
  }
}

/**
 * Плитка факта под hero. Баланс содержимого задан макетом: шапка (иконка +
 * подпись) сверху, крупное значение снизу, шеврон выровнен по строке значения,
 * а не по центру блока — иначе в плитке с подстрочником он уезжает вниз.
 *
 * Подпись приходит массивом строк, а не одной строкой с переносом: перенос
 * тут смысловой («Капитал / в работе»), и отдавать его автопереносу нельзя —
 * он сломается на другой ширине экрана.
 */
function HeroTile({
  icon,
  label,
  value,
  sub,
  share,
  onPress,
}: {
  icon: React.ComponentProps<typeof MaterialCommunityIcons>['name'];
  label: string[];
  value: string;
  sub?: string;
  /** 0..1 — тонкая зелёная полоса доли под суммой с процентом справа. */
  share?: number;
  onPress: () => void;
}) {
  return (
    <Pressable style={styles.heroStatTile} onPress={onPress}>
      <View style={styles.heroTileHead}>
        <View style={styles.heroTileIcon}>
          <MaterialCommunityIcons name={icon} size={19} color={tokens.accent.base} />
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          {label.map((line) => (
            <Text key={line} style={styles.heroStatLabel} numberOfLines={1}>{line}</Text>
          ))}
        </View>
      </View>
      <View style={styles.heroTileValueRow}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.heroStatValue} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}>
            {value}
          </Text>
          {sub ? <Text style={styles.heroTileSub} numberOfLines={1}>{sub}</Text> : null}
        </View>
        <View style={styles.heroTileChevron}>
          <MaterialIcons name="chevron-right" size={22} color={hexToRgba(tokens.accent.base, 0.75)} />
        </View>
      </View>
      {share !== undefined ? (
        <View style={styles.heroTileShareRow}>
          <View style={styles.heroTileTrack}>
            <View style={[styles.heroTileFill, { width: `${Math.min(Math.max(share * 100, 0), 100)}%` }]} />
          </View>
          <Text style={styles.heroTileShareText}>{Math.round(share * 100)}%</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

function pluralAccounts(n: number): string {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'счёт';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'счёта';
  return 'счетов';
}

function pluralAssets(n: number): string {
  const t = n % 100;
  if (t >= 11 && t <= 14) return 'активов';
  const d = n % 10;
  if (d === 1) return 'актив';
  if (d >= 2 && d <= 4) return 'актива';
  return 'активов';
}

/**
 * Точка пагинации слайдера целей — растёт и высветляется как чистая функция
 * расстояния между pos (непрерывная позиция слайдера) и «родной» позицией
 * этой точки (index * SLIDE_W). Никакой привязки к дискретному активному
 * индексу — поэтому анимация синхронна с пальцем, а не догоняет его постфактум.
 */
function GoalDot({ index, pos }: { index: number; pos: SharedValue<number> }) {
  const style = useAnimatedStyle(() => {
    const input = [(index - 1) * SLIDE_W, index * SLIDE_W, (index + 1) * SLIDE_W];
    return {
      width: interpolate(pos.value, input, [DOT_W, DOT_ACTIVE_W, DOT_W], Extrapolation.CLAMP),
      opacity: interpolate(pos.value, input, [0.3, 1, 0.3], Extrapolation.CLAMP),
    };
  });
  // Стартовая геометрия — обычным стилем. Анимированный стиль применяется
  // воркетом уже ПОСЛЕ коммита, а ширины в базовом стиле нет, поэтому до
  // первого прохода Reanimated точки висели вью нулевой ширины (невидимыми).
  // Считаем от текущей позиции слайдера: на первом кадре точка сразу своего
  // размера, дальше её ведёт анимированный стиль.
  const home = index * SLIDE_W;
  const dist = Math.min(1, Math.abs(pos.value - home) / SLIDE_W);
  const initial = {
    width: DOT_ACTIVE_W + (DOT_W - DOT_ACTIVE_W) * dist,
    opacity: 1 + (0.3 - 1) * dist,
  };
  return <Animated.View style={[styles.goalDotBase, initial, style]} />;
}

export default function HomeScreen() {
  const { data, loading, updateGoal } = useData();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const [sortIdx, setSortIdx] = useState(0);
  // Слайдер целей — на reanimated+gesture-handler (UI-поток целиком, без
  // ScrollView/onScroll): pos — непрерывная позиция в пикселях, всё остальное
  // (сдвиг трека, ширина/прозрачность точек) — interpolate от расстояния до
  // «родной» позиции элемента. Раньше гоняли через RN Animated + onScroll —
  // width/backgroundColor не поддерживают нативный драйвер, поэтому анимация
  // спотыкалась на нативном снэпе страницы (JS-поток не поспевал).
  const goalPos = useSharedValue(0);
  const goalStartPos = useSharedValue(0);
  const scrollRef = useRef<ScrollView>(null);
  const assetsSectionRef = useRef<View>(null);
  // Маска статус-бара опускается, пока экран не прокручен: иначе она срезает
  // верх живого поля серой полосой. На расфокусе обязаны вернуть её —
  // остальные экраны про эту механику не знают и рассчитывают на маску.
  const scrollY = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler((e) => {
    scrollY.value = e.contentOffset.y;
    statusBarVeil.value = veilForOffset(e.contentOffset.y);
  });
  useFocusEffect(
    useCallback(() => {
      statusBarVeil.value = veilForOffset(scrollY.value);
      return () => { statusBarVeil.value = 1; };
    }, [scrollY]),
  );

  const views = useMemo(() => buildAssetViews(data), [data]);
  const summary = useMemo(() => portfolioTotals(data), [data]);
  const runRate = useMemo(() => incomeRunRateSeries(data, 30), [data]);
  // С 2027 года налог удерживают банки, а самому остаётся только доплата —
  // числа из taxYear, как во всех остальных экранах.
  const today = addDays(new Date(), 0);
  const ty = useMemo(() => taxYearOf(data, new Date().getFullYear()), [data, today]);
  const position = useMemo(() => taxPosition(data, ty, ty.fact, today, new Date()), [data, ty, today]);
  // Для агентского режима факт уже рассчитан в taxYear. Месячные графики
  // и прогноз по каждому активу на главной не нужны.
  const legacy = useMemo(() => ty.agent ? undefined : analyticsSummary(data), [data, ty.agent]);
  const bankPaid = legacy?.selfAccrued ?? ty.fact.paid;
  // Свёрнут по умолчанию: на главной нужен ответ «сколько без налога / сколько
  // доплатить», полоса и разбивка — по запросу.
  const [taxOpen, setTaxOpen] = useState(false);
  // События СЕГОДНЯ (кроме просрочки — она не праздник, а повод действовать):
  // герой переключается на них, поле вспыхивает. См. heroState → celebration.
  // Их может быть несколько: счета обычно платят первого числа все разом, и
  // показать только один — значит спрятать остальной доход.
  const todayEvents = useMemo(() => eventsToday(data), [data]);
  const heroEvent = todayEvents[0] ?? null;
  // В день события герой уже рассказывает о нём — в «Дальше» его не повторяем.
  const hideToday = !!heroEvent;
  const focusEvent = useMemo(() => nextFocusEvent(data, hideToday), [data, hideToday]);
  const heroEventTotal = todayEvents.reduce((sum, e) => sum + e.amountBase, 0);
  // Площадка события — для логотипа рядом с названием: «принёс доход» без
  // лица банка читается безлично, а лого опознаётся быстрее текста.
  const heroEventView = heroEvent ? views.find((v) => v.asset.id === heroEvent.assetId) : undefined;
  // Логотипы всех площадок дня — по ним событие опознаётся быстрее, чем по тексту.
  const heroEventOrgs = useMemo(() => {
    const seen = new Map<string, (typeof views)[number]['organization']>();
    for (const e of todayEvents) {
      const v = views.find((x) => x.asset.id === e.assetId);
      if (v && !seen.has(v.organization.id)) seen.set(v.organization.id, v.organization);
    }
    return [...seen.values()].slice(0, 3);
  }, [todayEvents, views]);
  // Выбор «оставить или в кошелёк» есть только у бессрочных: у срочного вклада
  // выплата уходит на другой счёт, оставлять там нечего (см. buildRealisations).
  const heroPayoutItems = useMemo(
    () => todayEvents.filter((e) => {
      const v = views.find((x) => x.asset.id === e.assetId);
      return e.kind === 'payout' && v?.instrument.behavior === 'perpetual';
    }),
    [todayEvents, views],
  );
  const heroPayoutChoice = heroPayoutItems.length > 0;
  // Пока решение не принято — кнопка называет сам выбор; когда всё разобрано,
  // звать «забрать или оставить» уже не о чем.
  const heroPayoutPending = heroPayoutItems.some((e) => {
    const v = views.find((x) => x.asset.id === e.assetId);
    return !(v?.asset.payouts ?? []).some((p) => p.date === e.date);
  });
  const hero = useMemo(
    () =>
      heroState({
        incomePerDay: summary.incomePerDay,
        daily: runRate,
        assetCount: views.length,
        workingCapital: summary.workingCapital + iisCapital(data),
        freeCapital: freeCapitalBalance(data),
        premiumToKeyRate: summary.premiumToKeyRate,
        eventToday: heroEvent ? (heroEvent.kind as 'payout' | 'maturity') : null,
      }),
    [summary, runRate, views.length, data, heroEvent],
  );
  // Праздник «отмечаем» один раз за запуск: useFocusEffect иначе бьёт хаптикой
  // на каждый возврат с другой вкладки.
  const celebrated = useRef<string | null>(null);
  useEffect(() => {
    if (!heroEvent) return;
    if (celebrated.current === heroEvent.date) return;
    celebrated.current = heroEvent.date;
    successBuzz();
  }, [heroEvent]);

  const liq = useMemo(() => liquidity(data), [data]);
  const liqTotal = liq.liquid + liq.frozen;
  const liqLiquidShare = liqTotal > 0 ? liq.liquid / liqTotal : 0;

  const idle = useMemo(() => idleCapital(data), [data]);

  const sort = SORTS[sortIdx];
  // Активы делятся по ликвидности: «можно снять сейчас» (бессрочные и срочные с
  // вышедшим сроком — тот же признак, что в liquidity()) и «освободятся по
  // сроку». Выбранная сортировка действует на ОБЕ группы: раньше вторая шла по
  // дате при подписи «по заработанному», и порядок выглядел сломанным.
  const isFrozen = (v: AssetView) => v.instrument.behavior === 'term' && (v.derived.daysRemaining ?? 0) > 0;
  const availableViews = useMemo(() => sortViews(views.filter((v) => !isFrozen(v)), sort.key), [views, sort.key]);
  const frozenViews = useMemo(() => sortViews(views.filter(isFrozen), sort.key), [views, sort.key]);

  // Цели — водопад по всем активным, но на Главной показываем только «голову
  // очереди» (первую незаполненную) — остальные ждут своей очереди, отдельно
  // им сейчас копиться не в что.
  const goals = useMemo(() => goalsProgress(data), [data]);
  // Приоритет как на экране «Цели»: сперва уже достигнутая-но-неархивная (её
  // давно пора отметить/убрать в архив), потом та, что реально ещё копится.
  // Архивную НЕ подставляем как заглушку — если активных/неархивных нет,
  // слайда для этой категории просто не будет (не висит мёртвым грузом).
  const activeGoal = goals.find((g) => g.isComplete && g.goal.status === 'active')
    ?? goals.find((g) => !g.isComplete && g.goal.status === 'active');
  // «Темп дохода»/«Капитал» — измерители, не участвуют в очереди, поэтому
  // на Главную попадает первая ещё не архивная цель каждого вида (createdAt) —
  // достигнутая-но-неархивная тоже годится (не перестаёт быть достижением),
  // архивная — нет, вне зависимости от isComplete.
  const metrics = useMemo(() => standaloneGoalsProgress(data), [data]);
  const incomeRateGoal = metrics.find((m) => m.goal.kind === 'incomeRate' && m.goal.status === 'active');
  const capitalGoal = metrics.find((m) => m.goal.kind === 'capital' && m.goal.status === 'active');
  const hasAnyGoal = !!activeGoal || !!incomeRateGoal || !!capitalGoal;
  type GoalSlide =
    | { kind: 'amount'; p: GoalProgress }
    | { kind: 'incomeRate' | 'capital'; m: GoalMetric };
  const goalSlides: GoalSlide[] = [
    ...(activeGoal ? [{ kind: 'amount' as const, p: activeGoal }] : []),
    ...(incomeRateGoal ? [{ kind: 'incomeRate' as const, m: incomeRateGoal }] : []),
    ...(capitalGoal ? [{ kind: 'capital' as const, m: capitalGoal }] : []),
  ];
  const archiveGoal = async (goal: Goal) => {
    tapBuzz();
    await updateGoal({ ...goal, status: 'archived', archivedAt: new Date().toISOString() });
  };

  // Если архивировали слайд и число страниц сократилось — позиция могла
  // указывать за пределы нового списка, подтягиваем её обратно.
  useEffect(() => {
    const max = Math.max(0, goalSlides.length - 1) * SLIDE_W;
    if (goalPos.value > max) goalPos.value = withTiming(max, { duration: 240 });
  }, [goalSlides.length, goalPos]);

  const goalMaxIdx = Math.max(0, goalSlides.length - 1);
  // useMemo обязателен для gesture-handler v2 (наша версия ~2.31) — без него
  // объект жеста пересоздаётся на каждый рендер, и нативный распознаватель
  // переприкрепляется и теряет состояние на середине свайпа.
  const goalPan = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetX([-12, 12])
        .failOffsetY([-16, 16])
        .onStart(() => {
          cancelAnimation(goalPos);
          goalStartPos.value = goalPos.value;
        })
        .onUpdate((e) => {
          const max = goalMaxIdx * SLIDE_W;
          let p = goalStartPos.value - e.translationX;
          if (p < 0) p = p / 3;
          else if (p > max) p = max + (p - max) / 3;
          goalPos.value = p;
        })
        .onEnd((e) => {
          const cur = goalStartPos.value - e.translationX;
          const startIdx = Math.round(goalStartPos.value / SLIDE_W);
          let idx = Math.round(cur / SLIDE_W);
          if (e.velocityX < -250 && idx <= startIdx) idx = startIdx + 1;
          else if (e.velocityX > 250 && idx >= startIdx) idx = startIdx - 1;
          if (idx < 0) idx = 0;
          else if (idx > goalMaxIdx) idx = goalMaxIdx;
          goalPos.value = withTiming(idx * SLIDE_W, { duration: 420, easing: ReanimatedEasing.out(ReanimatedEasing.cubic) });
        }),
    [goalMaxIdx, goalPos, goalStartPos],
  );
  const goalTrackStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: -goalPos.value }],
  }));

  if (loading) {
    return (
      <ScreenBackground>
        <View style={styles.center}><ActivityIndicator color={tokens.accent.base} /></View>
      </ScreenBackground>
    );
  }

  const hasAssets = views.length > 0;
  const hasArchived = data.assets.some((a) => a.status !== 'active');
  const cur = data.settings.defaultCurrency;
  const eventTone = focusEvent?.kind === 'overdue' ? tokens.semantic.warning : tokens.accent.base;
  // Площадка события: её лого в центре кольца и её цвет в заливке — по лицу
  // банка актив опознаётся быстрее, чем по названию.
  const focusOrg = focusEvent ? views.find((v) => v.asset.id === focusEvent.assetId)?.organization : undefined;
  const focusHue = focusEvent?.kind === 'overdue' ? tokens.semantic.warning : focusOrg?.color ?? tokens.accent.base;
  // Тап по «Доступно сейчас» — якорь вниз, к списку активов на этом же экране.
  // measureLayout — координаты цели относительно ScrollView, а не окна.
  const scrollToAssets = () => {
    assetsSectionRef.current?.measureLayout(
      scrollRef.current as unknown as React.ComponentRef<typeof View>,
      (_x, y) => scrollRef.current?.scrollTo({ y: Math.max(0, y - 12), animated: true }),
    );
  };
  // Прогресс по лимиту считаем от УЖЕ накопленного дохода (на сегодня), а не от
  // прогноза за год. Лимит — льгота только для активов «доплатить самому»:
  // те, где банк удерживает налог сам, в этом дележе не участвуют вообще.
  const taxLimit = ty.fact.limit;
  const taxRemain = Math.max(0, taxLimit - bankPaid);
  const taxYear = new Date().getFullYear();
  const taxOver = bankPaid > taxLimit;
  const taxExcess = Math.max(0, bankPaid - taxLimit);
  // Бар — обратный отсчёт: пока лимит не выбран, заполнена ОСТАВШАЯСЯ доля и
  // она утекает; лимит пробит — бар заполняется заново другим цветом, уже
  // превышением (в масштабе того же лимита).
  const taxBarPct = taxLimit > 0
    ? Math.max(0, Math.min(100, ((taxOver ? bankPaid - taxLimit : taxRemain) / taxLimit) * 100))
    : 0;
  // Не предсказываем дату по дневному начислению. Срок по фактическому
  // графику выплат показываем на экране налогов без прохода taxCurve здесь.
  const taxEta = legacy && limitEta(taxRemain, legacy.selfIncomePerDay, taxOver);
  const taxLimitEta = taxEta ? limitEtaUntil(taxEta) : null;
  // За вычетом уже уплаченного — то, что площадки ЕЩЁ спишут.
  const taxPaidYear = legacy?.taxPaidYear ?? 0;
  const taxWithheldRemaining = Math.max(0, (legacy?.taxAccruedWithheld ?? 0) - taxPaidYear);
  const taxToPay = ty.agent ? position?.toPay ?? 0 : ty.fact.toPay;
  const taxOwes = !ty.agent || taxToPay >= 1;
  const taxOverLabel = !ty.agent
    ? `Доплатить до 1 декабря ${taxYear + 1}`
    : taxOwes ? '~ Доплата на сегодня' : 'Удержали банки · оценка';
  const taxOverNote = !ty.agent
    ? null
    : taxOwes
      ? `Банки удержали ${formatMoney(ty.fact.withheld, { currency: cur, kopecks: 'hide' })}`
      : position ? 'Итог за год рассчитает ФНС' : 'Уточните доход для расчёта доплаты';
  // Спрашиваем про доход, только когда ответ что-то меняет.
  const askIncome = ty.agent && !position;
  // Колонки для быстрого считывания — только те, где есть что показать.
  // С 2027 года площадка удерживает с каждой выплаты, «уже / ещё» не нужно.
  const taxCells: { key: string; label: string; value: number; color: string }[] = ty.agent ? (
    ty.full.platform.tax > 0.5 ? [
      { key: 'fact', label: 'На сегодня', value: ty.fact.platform.tax, color: tokens.text.primary },
      { key: 'year', label: '~ за год', value: ty.full.platform.tax, color: tokens.value.forecast },
    ] : []
  ) : [
    ...(taxPaidYear > 0.5
      ? [{ key: 'paid', label: 'Уже удержано', value: taxPaidYear, color: tokens.text.primary }]
      : []),
    ...(taxWithheldRemaining > 0.5
      ? [{ key: 'withheld', label: 'Ещё удержат', value: taxWithheldRemaining, color: tokens.value.forecast }]
      : []),
  ];

  return (
    <ScreenBackground>
      <Animated.ScrollView
        ref={scrollRef as never}
        onScroll={onScroll}
        scrollEventThrottle={16}
        contentContainerStyle={{
          paddingTop: tokens.spacing.screenTop,
          paddingHorizontal: tokens.spacing.screenH,
          paddingBottom: insets.bottom + 90,
        }}
        showsVerticalScrollIndicator={false}
      >
        {/* Зона hero. Живое поле лежит первым ребёнком БЕЗ padding'а у родителя:
            absolute top:0/left:0 тогда однозначен и не зависит от того, считает
            ли Yoga инсеты абсолютных детей от padding-box или от content-box.
            Отрицательные margin'ы выносят зону на всю ширину и под шапку. */}
        <View style={styles.heroZone}>
          {hasAssets ? (
            <HeroField height={HERO_FIELD_H} intensity={hero.intensity} warmth={hero.warmth} event={hero.celebration ? 1 : 0} />
          ) : null}
          <View style={styles.heroZoneInner}>
            <View style={styles.topRow}>
              <Text style={styles.wordmark}>CapFlow</Text>
              <View style={styles.topActions}>
                <Pressable style={styles.iconBtn} onPress={() => router.push('/search')} hitSlop={8}>
                  <MaterialIcons name="search" size={22} color={tokens.text.secondary} />
                </Pressable>
                <Pressable style={styles.addBtn} onPress={() => router.push('/asset/form')} hitSlop={8}>
                  <MaterialCommunityIcons name="plus" size={24} color={tokens.text.inverse} />
                </Pressable>
              </View>
            </View>

            {/* Весь блок «сегодня принесёт» — ссылка в календарь: там этот же
                доход разложен по дням, и это единственный вопрос, который
                возникает к цифре («а дальше сколько?»). */}
            {hasAssets ? (
              heroEvent ? (
                /* Третье состояние поля из спеки: в день события герой говорит
                   про СОБЫТИЕ, а обычный дневной доход уезжает вниз мелким —
                   он никуда не делся, просто сегодня не он главный. */
                <Pressable
                  style={styles.heroMain}
                  onPress={() => {
                    tapBuzz();
                    if (heroPayoutChoice) {
                      openPayoutSheet(heroPayoutItems.map((e) => ({ assetId: e.assetId, date: e.date })));
                    } else router.push(`/asset/${heroEvent.assetId}`);
                  }}
                >
                  <View style={styles.heroEventTitleRow}>
                    {heroEventOrgs.map((o) => (
                      <OrgLogo
                        key={o.id}
                        color={o.color}
                        logo={o.logo}
                        imageUri={o.customImageUri}
                        size={22}
                        variant="bare"
                      />
                    ))}
                    <Text style={styles.heroEventTitle} numberOfLines={1}>
                      {todayEvents.length > 1
                        ? `${todayEvents.length} ${pluralAccounts(todayEvents.length)} принесли доход`
                        : heroEvent.kind === 'maturity'
                          ? `«${heroEvent.name}» завершился`
                          : `«${heroEvent.name}» принёс доход`}
                    </Text>
                  </View>
                  <Text style={styles.heroValue} numberOfLines={1} adjustsFontSizeToFit>
                    +{formatMoney(heroEventTotal, { currency: cur, kopecks: 'hide' })}
                  </Text>
                  <View style={styles.heroCta}>
                    <Text style={styles.heroCtaText}>
                      {heroEvent.kind === 'maturity'
                        ? 'Можно переложить'
                        : heroPayoutChoice
                          ? heroPayoutPending ? 'Забрать или оставить' : 'Подробнее о выплатах'
                          : 'Открыть актив'}
                    </Text>
                    <MaterialIcons name="arrow-forward" size={15} color={tokens.accent.base} />
                  </View>
                  <Text style={styles.heroDemotedLabel}>Сегодня принесёт</Text>
                  <Text style={styles.heroDemotedValue}>
                    +{formatMoney(summary.incomePerDay, { currency: cur, kopecks: 'hide' })}
                  </Text>
                </Pressable>
              ) : (
                <Pressable style={styles.heroMain} onPress={() => router.push('/calendar')}>
                  <Text style={styles.heroLabel}>Сегодня принесёт</Text>
                  <Text style={styles.heroValue} numberOfLines={1} adjustsFontSizeToFit>
                    +{formatMoney(summary.incomePerDay, { currency: cur, kopecks: 'hide' })}
                  </Text>
                  <View style={styles.heroStatusRow}>
                    <View style={[styles.heroStatusDot, { backgroundColor: hero.tone }]} />
                    <Text style={styles.heroStatus}>{hero.label}</Text>
                  </View>
                </Pressable>
              )
            ) : null}

          </View>
        </View>

        {hasAssets ? (
          <>
            {/* Бенто-пара: капитал и сколько из него можно снять сейчас.
                Ликвидность раньше была громоздкой карточкой над активами —
                здесь она ответ на первый вопрос дня, рядом с капиталом. */}
            <View style={styles.heroStatsRow}>
              <HeroTile
                icon="wallet-outline"
                label={['Капитал', 'в работе']}
                value={formatMoney(summary.workingCapital + iisCapital(data), { currency: cur, kopecks: 'hide' })}
                onPress={() => router.push('/analytics')}
              />
              <HeroTile
                icon="lock-open-variant-outline"
                label={['Доступно', 'сейчас']}
                value={formatMoney(liq.liquid, { currency: cur, kopecks: 'hide' })}
                share={liqLiquidShare}
                onPress={scrollToAssets}
              />
            </View>
            {/* Ближайшее событие — одна фокус-карточка; весь тап — в календарь,
                где разложены остальные. */}
            {focusEvent ? (
              <Pressable
                style={[styles.heroEventPill, focusEvent.kind === 'overdue' && styles.heroEventPillAlert]}
                onPress={() => { tapBuzz(); router.push('/calendar'); }}
              >
                {/* Порядок: КТО (лого в кольце, название, банк) и СКОЛЬКО справа —
                    сверху; КОГДА — нижней строкой под разделителем.
                    Раньше тип события, название, сумма и дата шли вперемешку. */}
                <View style={styles.heroEventRow}>
                  {/* Кольцо вплотную вокруг лого, как круги в Cointy: бледный тон
                      цвета банка — трек, сам цвет — пройденная часть срока или
                      периода выплаты. */}
                  <ProgressRing progress={focusEvent.progress} color={focusHue} innerSize={44}>
                    {focusOrg ? (
                      <OrgLogo
                        color={focusOrg.color}
                        logo={focusOrg.logo}
                        imageUri={focusOrg.customImageUri}
                        size={44}
                        radius={22}
                        variant="solid"
                        bordered={false}
                      />
                    ) : (
                      <MaterialCommunityIcons name="flag-outline" size={20} color={focusHue} />
                    )}
                  </ProgressRing>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.heroEventName} numberOfLines={1}>{focusEvent.name}</Text>
                    <Text style={styles.heroEventOrg} numberOfLines={1}>
                      {focusOrg?.name ?? ''}
                    </Text>
                  </View>
                  {focusEvent.amount > 0.5 ? (
                    <View style={styles.heroEventWhen}>
                      <Text
                        style={[
                          styles.heroEventAmount,
                          { color: focusEvent.kind === 'payout' ? tokens.value.forecast : tokens.text.primary },
                        ]}
                        numberOfLines={1}
                      >
                        {focusEvent.kind === 'payout' ? '+' : ''}
                        {formatMoney(focusEvent.amount, { currency: focusEvent.currency, kopecks: 'hide' })}
                      </Text>
                      <Text style={styles.heroEventAmountLabel}>
                        {focusEvent.kind === 'payout' ? '~ выплата' : focusEvent.kind === 'overdue' ? 'без процентов' : 'освободится'}
                      </Text>
                    </View>
                  ) : null}
                </View>
                <View style={styles.heroEventBottom}>
                  <MaterialCommunityIcons
                    name={focusEvent.kind === 'overdue' ? 'alert-circle-outline' : 'calendar-blank-outline'}
                    size={14}
                    color={eventTone}
                  />
                  {/* Тип события не пишем: его уже говорит подпись под суммой
                      («освободится» / «~ выплата»), а дата — главное в этой строке
                      и обрезаться не должна. */}
                  <Text style={[styles.heroEventWhenText, focusEvent.kind === 'overdue' && { color: eventTone }]} numberOfLines={1}>
                    {focusEvent.kind === 'overdue' ? (
                      `Срок истёк ${-focusEvent.daysRemaining} ${pluralDays(focusEvent.daysRemaining)} назад`
                    ) : (
                      <>
                        <Text style={styles.heroEventWhenStrong}>
                          {focusEvent.daysRemaining === 0 ? 'Сегодня' : formatDateShort(focusEvent.date)}
                        </Text>
                        {focusEvent.daysRemaining > 0
                          ? ` · через ${focusEvent.daysRemaining} ${pluralDays(focusEvent.daysRemaining)}`
                          : ''}
                      </>
                    )}
                  </Text>
                </View>
                {focusEvent.kind === 'overdue' && idle.total > 0 ? (
                  <View style={styles.heroEventFoot}>
                    <Text style={styles.heroEventFootText}>
                      {idle.count > 1 ? `${idle.count} ${pluralAssets(idle.count)}: ` : ''}
                      {formatMoney(idle.total, { currency: cur, kopecks: 'hide' })} без процентов
                      {' · '}теряете {`~${formatMoney(idle.lostPerDay, { currency: cur, kopecks: 'hide' })}${t.common.perDay}`.replace(/\s/g, '\u00A0').replace('/', '/\u2060')}
                    </Text>
                  </View>
                ) : null}
              </Pressable>
            ) : null}
            <View style={styles.sectionRow} ref={assetsSectionRef}>
              <View style={styles.sectionTitleWrap}>
                <Text style={styles.sectionTitleInline}>{t.home.assets}</Text>
                {/* Счётчик только от двух: при одном активе цифра «1» ничего не
                    сообщает, её и так видно. */}
                {views.length > 1 ? (
                  <Text style={styles.sectionCount}>{views.length}</Text>
                ) : null}
              </View>
              <Pressable
                style={styles.sortBtn}
                onPress={() => setSortIdx((i) => (i + 1) % SORTS.length)}
                hitSlop={8}
              >
                <MaterialIcons name="swap-vert" size={16} color={tokens.text.secondary} />
                <Text style={styles.sortText}>{sort.label}</Text>
              </Pressable>
            </View>
            {data.iis && <IisCard />}
            {/* Каждый актив — независимая карточка, а не строка в общей: так у
                него есть свои границы и воздух вокруг, и список перестаёт
                читаться однородной плитой. */}
            {frozenViews.length > 0 && availableViews.length > 0 ? (
              <Text style={styles.groupTitle}>Можно снять сейчас · {availableViews.length}</Text>
            ) : null}
            <View style={styles.assetCards}>
              {availableViews.map((v) => (
                <Card key={v.asset.id}>
                  <AssetRow view={v} />
                </Card>
              ))}
            </View>
            {frozenViews.length > 0 ? (
              <>
                <View style={styles.groupTitleRow}>
                  <MaterialIcons name="lock" size={13} color={tokens.text.tertiary} />
                  <Text style={[styles.groupTitle, styles.groupTitleInRow]}>
                    Освободятся по сроку · {frozenViews.length}
                  </Text>
                </View>
                <View style={styles.assetCards}>
                  {frozenViews.map((v) => (
                    <Card key={v.asset.id}>
                      <AssetRow view={v} />
                    </Card>
                  ))}
                </View>
              </>
            ) : null}
            {hasArchived ? (
              <Pressable style={styles.archiveLink} onPress={() => router.push('/archive')} hitSlop={8}>
                <MaterialCommunityIcons name="archive-outline" size={15} color={tokens.text.tertiary} />
                <Text style={styles.archiveLinkText}>Архив</Text>
              </Pressable>
            ) : null}
            <View style={styles.sectionRow}>
              <Text style={styles.sectionTitleInline}>Необлагаемый лимит</Text>
            </View>
            {/* Живая шкала: пока лимит не выбран — крупно остаток, полоса тает к
                нулю; лимит пробит — крупно налог на сегодня, полоса растёт.
                Полоса видна и в свёрнутом виде: это и есть смысл блока. Тап по
                карточке открывает налоги, стрелка раскрывает пояснение. */}
            <Pressable accessibilityRole="button" accessibilityLabel="Налоги" onPress={() => { tapBuzz(); router.push('/tax-breakdown' as never); }}>
              <Card>
                <View style={styles.txHead}>
                  <Text style={styles.txHeroLabel} numberOfLines={1}>
                    {taxOver ? taxOverLabel : 'Осталось без налога'}
                  </Text>
                  <View style={styles.txHeadRight}>
                    <Pressable style={styles.txRatePill} accessibilityRole="button"
                      accessibilityLabel={position ? `Оценка НДФЛ на сегодня ${position.rate}%` : 'Настройки налога'} onPress={() => router.push('/settings/tax')} hitSlop={8}>
                      <Text style={styles.txRateText}>{!ty.agent ? formatRates(ty.rates) : position ? `НДФЛ ~${position.rate}%` : 'Уточнить НДФЛ'}</Text>
                    </Pressable>
                    <Pressable hitSlop={6} accessibilityRole="button" accessibilityLabel="Пояснение к налогу"
                      accessibilityState={{ expanded: taxOpen }} onPress={() => { tapBuzz(); setTaxOpen(v => !v); }}>
                      <MaterialIcons name={taxOpen ? 'expand-less' : 'expand-more'} size={20} color={tokens.text.tertiary} />
                    </Pressable>
                  </View>
                </View>

                <Text style={[styles.txBig, taxOver && { color: tokens.value.tax }]} numberOfLines={1} adjustsFontSizeToFit>
                  {formatMoney(taxOver ? (taxOwes ? taxToPay : ty.fact.withheld) : taxRemain, { currency: cur, kopecks: 'hide' })}
                </Text>
                {taxLimitEta ? <Text style={styles.txEta}>{taxLimitEta}</Text> : null}
                <View style={styles.txTrack}>
                  {taxBarPct > 0 ? (
                    <LinearGradient
                      colors={[hexToRgba(tokens.value.tax, 0.55), tokens.value.tax]}
                      start={{ x: 0, y: 0 }}
                      end={{ x: 1, y: 0 }}
                      style={[styles.txFill, { width: `${Math.max(taxBarPct, taxOver ? 2 : 0)}%` }]}
                    />
                  ) : null}
                </View>
                <View style={styles.txEnds}>
                  {taxOver ? (
                    <>
                      <Text style={styles.txEndText} numberOfLines={1}>
                        <Text style={styles.txEndStrong}>{formatMoney(bankPaid, { currency: cur, kopecks: 'hide' })}</Text>
                        {' / '}{formatMoney(taxLimit, { currency: cur, kopecks: 'hide' })}
                      </Text>
                      <Text style={[styles.txEndText, { color: tokens.value.tax }]} numberOfLines={1}>
                        +{formatMoney(taxExcess, { currency: cur, kopecks: 'hide' })} сверх лимита
                      </Text>
                    </>
                  ) : (
                    <>
                      <Text style={styles.txEndText} numberOfLines={1}>
                        Накоплено <Text style={styles.txEndStrong}>{formatMoney(bankPaid, { currency: cur, kopecks: 'hide' })}</Text>
                      </Text>
                      <Text style={styles.txEndText} numberOfLines={1}>
                        Лимит <Text style={styles.txEndStrong}>{formatMoney(taxLimit, { currency: cur, kopecks: 'hide' })}</Text>
                      </Text>
                    </>
                  )}
                </View>
                {taxOver && taxOverNote ? <Text style={styles.txNote}>{taxOverNote}</Text> : null}

                {taxOpen ? (
                  <>
                    {askIncome ? (
                      <Pressable
                        style={styles.txInfoRow}
                        onPress={() => { tapBuzz(); router.push('/settings/tax'); }}
                        hitSlop={6}
                      >
                        <MaterialCommunityIcons name="help-circle-outline" size={16} color={tokens.accent.base} />
                        <Text style={styles.txInfoText}>Уточнить доход для расчёта НДФЛ</Text>
                        <MaterialIcons name="chevron-right" size={18} color={tokens.accent.base} />
                      </Pressable>
                    ) : null}
                    <Pressable
                      style={styles.txInfoRow}
                      onPress={() => { tapBuzz(); router.push('/tax-breakdown' as never); }}
                      hitSlop={6}
                    >
                      <MaterialCommunityIcons name="information-outline" size={16} color={tokens.accent.base} />
                      <Text style={styles.txInfoText}>Как считается налог за {taxYear} год</Text>
                      <MaterialIcons name="chevron-right" size={18} color={tokens.accent.base} />
                    </Pressable>
                    {taxCells.length > 0 ? (
                      /* Доход, который в лимит не входит: налог с него удерживают
                         за тебя. Своя плашка, чтобы не читалось продолжением лимита. */
                      <View style={styles.txPanel}>
                        <View style={styles.txPanelHead}>
                          <View style={styles.txPanelIcon}>
                            <MaterialCommunityIcons name="bank-outline" size={16} color={tokens.value.tax} />
                          </View>
                          <Text style={styles.txPanelTitle} numberOfLines={2}>
                            {ty.agent ? 'ЦФА и купоны: налог без лимита' : 'Налог удержит банк (не входит в лимит)'}
                          </Text>
                        </View>
                        <View style={styles.txCells}>
                          {taxCells.map((c, i) => (
                            <React.Fragment key={c.key}>
                              {i > 0 ? <View style={styles.txCellSep} /> : null}
                              <View style={styles.txCell}>
                                <Text style={styles.txCellLabel} numberOfLines={1}>{c.label}</Text>
                                <Text style={[styles.txCellValue, { color: c.color }]} numberOfLines={1} adjustsFontSizeToFit>
                                  {formatMoney(c.value, { currency: cur, kopecks: 'hide' })}
                                </Text>
                              </View>
                            </React.Fragment>
                          ))}
                        </View>
                      </View>
                    ) : null}
                  </>
                ) : null}
              </Card>
            </Pressable>
            {/* marginBottom:0, когда есть слайдер — его карточка сама даёт 14px
                сверху через paddingVertical у goalSlidePage (нужен и для отступа
                снизу тоже), обычные 14 от sectionRow добавились бы поверх этого,
                и итоговый отступ стал бы вдвое больше, чем у других секций.
                Без слайдера (пустое состояние — обычный Card без своего паддинга
                сверху) — оставляем стандартные 14, как везде. */}
            <View style={[styles.sectionRow, goalSlides.length > 0 && { marginBottom: 0 }]}>
              <Text style={styles.sectionTitleInline}>Текущие цели</Text>
              {hasAnyGoal ? (
                <Pressable onPress={() => router.push('/settings/goals')} hitSlop={8}>
                  <Text style={styles.link}>Все цели</Text>
                </Pressable>
              ) : null}
            </View>
            {goalSlides.length > 0 ? (
              <>
                {/* Слайдер целиком на UI-потоке (reanimated + gesture-handler, без
                    ScrollView/onScroll): goalPos — непрерывная позиция в пикселях,
                    трек и точки пагинации — чистые interpolate от неё же. Синхронно
                    с пальцем в любой момент, включая финальный снэп после отпускания. */}
                <View style={styles.goalSliderClip}>
                  <GestureDetector gesture={goalPan}>
                    <Animated.View style={[styles.goalTrack, goalTrackStyle]}>
                      {/* Карточки на главной специально нетапабельны (onPress не передаём) —
                          экран целей открывается через «Все цели» рядом с заголовком, а не
                          случайным тапом по карточке во время свайпа слайдера. */}
                      {goalSlides.map((slide, i) => (
                        <View key={i} style={styles.goalSlidePage}>
                          {slide.kind === 'amount' ? (
                            <ActiveGoalCard
                              p={slide.p}
                              cur={cur}
                              onArchive={() => archiveGoal(slide.p.goal)}
                            />
                          ) : (
                            <MetricCard
                              m={slide.m}
                              cur={cur}
                              onArchive={() => archiveGoal(slide.m.goal)}
                            />
                          )}
                        </View>
                      ))}
                    </Animated.View>
                  </GestureDetector>
                </View>
                {goalSlides.length > 1 ? (
                  <View style={styles.goalDotsWrap}>
                    <View style={styles.goalDots}>
                      {goalSlides.map((_, i) => i).reverse().map((i) => (
                        <GoalDot key={i} index={i} pos={goalPos} />
                      ))}
                    </View>
                  </View>
                ) : null}
              </>
            ) : (
              <Pressable onPress={() => router.push('/settings/goal-form')}>
                <Card>
                  <View style={styles.goalEmptyRow}>
                    <View style={styles.goalEmptyIcon}>
                      <MaterialIcons name="flag" size={20} color={tokens.accent.base} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.goalEmptyTitle}>Создайте цель</Text>
                      <Text style={styles.goalEmptyHint}>Доход портфеля начнёт копиться на неё</Text>
                    </View>
                    <MaterialIcons name="chevron-right" size={22} color={tokens.text.tertiary} />
                  </View>
                </Card>
              </Pressable>
            )}

          </>
        ) : (
          <>
            {data.iis && <IisCard />}
            {!data.iis && <EmptyAssets />}
          </>
        )}
      </Animated.ScrollView>
    </ScreenBackground>
  );
}

function EmptyAssets() {
  const router = useRouter();
  return (
    <Card style={styles.empty}>
      <MaterialCommunityIcons name="bank-plus" size={40} color={tokens.accent.base} />
      <Text style={styles.emptyTitle}>{t.home.emptyTitle}</Text>
      <Text style={styles.emptyHint}>{t.home.emptyHint}</Text>
      <Pressable style={styles.emptyBtn} onPress={() => router.push('/asset/form')}>
        <Text style={styles.emptyBtnText}>{t.home.addAsset}</Text>
      </Pressable>
    </Card>
  );
}

/** Высота живого поля. Фиксированная: шейдеру размер нужен на первом кадре,
 *  а зона ровно такой же высоты (minHeight) — поле никуда не вылезает. */
const HERO_FIELD_H = 380;
const SLIDE_W = Dimensions.get('window').width;
const DOT_W = 6;
const DOT_GAP = 5;
const DOT_ACTIVE_W = 16;

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  topRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: tokens.spacing.xl },
  wordmark: { fontSize: 28, fontWeight: '800', color: tokens.text.primary, letterSpacing: -0.4 },
  topActions: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.sm },
  // Просто полупрозрачная заливка, БЕЗ живого блюра: BlurView здесь оказался
  // внутри той же цели блюра, которую сам же и размывает (корень экрана из
  // BlurTargetRoot), и приложение падало на первом же запуске. Таб-бар так
  // может — он рисуется навигатором и потомком экрана не является.
  iconBtn: {
    width: 44, height: 44, borderRadius: tokens.radius.pill,
    backgroundColor: hexToRgba(tokens.surface.white, 0.55), borderWidth: 1, borderColor: tokens.surface.glassBorder,
    alignItems: 'center', justifyContent: 'center',
  },
  addBtn: { width: 44, height: 44, borderRadius: tokens.radius.pill, backgroundColor: tokens.accent.base, alignItems: 'center', justifyContent: 'center' },
  // marginTop/marginBottom — на самой строке, не на заголовке: раньше они висели
  // на sectionTitle, и alignItems:'center' центрировал соседнюю ссылку по всей
  // высоте ЭТИХ полей (40+14), а не по строке текста — ссылка «улетала» выше
  // заголовка. Заголовок внутри строки — sectionTitleInline, без своих отступов.
  sectionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 40, marginBottom: 14 },
  // Отступы/паддинг — канон заголовков секций, устоявшийся в аналитике
  // (см. CLAUDE.md → «Канон экранов»): 40 сверху, 14 снизу, 8 слева.
  sectionTitleInline: { ...textRole.sectionTitle, paddingLeft: 8 },
  // baseline, а не center: мелкая цифра рядом с 20-пунктовым заголовком должна
  // стоять на его строке, иначе висит в воздухе по центру высоты.
  sectionTitleWrap: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  // Счётчик — приглушённая цифра рядом с заголовком, без рамок и подписи:
  // это справочная деталь, а не второй заголовок.
  sectionCount: { ...textRole.chip, color: tokens.text.tertiary },
  link: textRole.link,
  sortBtn: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  sortText: { ...textRole.chip, color: tokens.text.secondary },
  // gap 4, как у списка инструментов внутри группы (`app/catalog/instruments.tsx`
  // → styles.list): карточки отдельные, но раздел читается цельным, а не
  // рассыпается на пять независимых блоков.
  assetCards: { gap: 4 },
  // Подзаголовок группы внутри раздела «Активы» — мельче заголовка секции.
  groupTitle: {
    ...textRole.blockLabel,
    paddingLeft: 8,
    marginTop: tokens.spacing.lg,
    marginBottom: tokens.spacing.sm,
  },
  groupTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingLeft: 8, marginTop: tokens.spacing.lg, marginBottom: tokens.spacing.sm },
  groupTitleInRow: { paddingLeft: 0, marginTop: 0, marginBottom: 0 },
  archiveLink: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: tokens.spacing.chip, paddingVertical: tokens.spacing.md },
  archiveLinkText: { ...textRole.chip, color: tokens.text.tertiary },
  txHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: tokens.spacing.md },
  txHeroLabel: { ...blockText.label, flexShrink: 1 },
  txRatePill: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: hexToRgba(tokens.value.tax, 0.12),
    borderRadius: tokens.radius.pill,
    paddingLeft: tokens.spacing.tight, paddingRight: tokens.spacing.chip, paddingVertical: 6,
  },
  txRateText: { ...textRole.pill, color: tokens.value.tax },
  txHeadRight: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.xs },
  txBig: blockText.value,
  txEta: { ...textRole.rowSubtitle, color: tokens.value.forecast, marginTop: 2 },
  txNote: { ...textRole.rowSubtitle, color: tokens.text.secondary, marginTop: tokens.spacing.sm },
  txTrack: { height: 8, borderRadius: 4, backgroundColor: hexToRgba(tokens.value.tax, 0.12), overflow: 'hidden', marginTop: tokens.spacing.md },
  txFill: { height: 8, borderRadius: 4 },
  txEnds: { flexDirection: 'row', justifyContent: 'space-between', gap: tokens.spacing.md, marginTop: 10 },
  txEndText: { ...textRole.rowSubtitle, flexShrink: 1 },
  txEndStrong: { fontFamily: font.semibold, color: tokens.text.primary },
  txInfoRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: tokens.spacing.lg },
  txInfoText: { ...textRole.chip, color: tokens.accent.base, flex: 1 },
  txPanel: {
    backgroundColor: hexToRgba(tokens.value.tax, 0.06),
    borderRadius: tokens.radius.md,
    paddingHorizontal: tokens.spacing.lg,
    paddingVertical: 14,
    marginTop: tokens.spacing.lg,
  },
  txPanelHead: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.sm, marginBottom: tokens.spacing.md },
  txPanelIcon: {
    width: 28, height: 28, borderRadius: 10,
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: hexToRgba(tokens.value.tax, 0.12),
  },
  txPanelTitle: { ...textRole.rowTitle, fontFamily: font.semibold, flexShrink: 1 },
  txCells: { flexDirection: 'row', alignItems: 'stretch' },
  txCell: { flex: 1, minWidth: 0 },
  txCellSep: { width: 1, backgroundColor: hexToRgba(tokens.value.tax, 0.15), marginHorizontal: tokens.spacing.md },
  txCellLabel: { ...textRole.rowSubtitle, color: tokens.text.secondary },
  txCellValue: { ...textRole.statValue, marginTop: 4 },
  empty: { alignItems: 'center', paddingVertical: tokens.spacing.xxl },
  emptyTitle: { fontSize: tokens.typography.title, fontWeight: '600', color: tokens.text.primary, marginTop: tokens.spacing.md },
  emptyHint: { fontSize: tokens.typography.label, color: tokens.text.secondary, textAlign: 'center', marginTop: tokens.spacing.sm, paddingHorizontal: tokens.spacing.lg },
  emptyBtn: { marginTop: tokens.spacing.lg, backgroundColor: tokens.accent.base, paddingHorizontal: tokens.spacing.xl, paddingVertical: tokens.spacing.md, borderRadius: tokens.radius.pill },
  emptyBtnText: { color: tokens.text.inverse, fontWeight: '600', fontSize: tokens.typography.label },
  heroZone: {
    marginTop: -tokens.spacing.screenTop,
    marginHorizontal: -tokens.spacing.screenH,
    minHeight: HERO_FIELD_H,
  },
  heroZoneInner: { paddingTop: tokens.spacing.screenTop, paddingHorizontal: tokens.spacing.screenH },
  heroMain: { alignItems: 'center', marginTop: 46 },
  heroLabel: { fontSize: tokens.typography.label, lineHeight: tokens.typography.label + 2, fontFamily: font.medium, color: tokens.text.secondary },
  heroValue: {
    fontSize: 42,
    lineHeight: 52,
    // Не extrabold: в интерфейсе больше нигде такого веса нет, и сумма
    // выпадала из набора. SemiBold на 42pt держит акцент сама по себе.
    fontFamily: font.semibold,
    color: tokens.text.primary,
    marginTop: 6,
    letterSpacing: -1,
  },
  heroEventTitleRow: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.sm, maxWidth: '100%' },
  heroEventTitle: {
    flexShrink: 1,
    fontSize: tokens.typography.label,
    lineHeight: tokens.typography.label + 4,
    fontFamily: font.medium,
    color: tokens.text.secondary,
    textAlign: 'center',
  },
  heroCta: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    marginTop: tokens.spacing.md,
    backgroundColor: hexToRgba(tokens.surface.white, 0.72),
    borderRadius: tokens.radius.pill,
    paddingHorizontal: tokens.spacing.lg, paddingVertical: tokens.spacing.tight,
    boxShadow: tokens.shadow.subtle,
  },
  heroCtaText: { fontSize: tokens.typography.caption, lineHeight: tokens.typography.caption + 2, fontFamily: font.semibold, color: tokens.accent.base },
  heroDemotedLabel: { fontSize: tokens.typography.hint, lineHeight: 15, fontFamily: font.medium, color: tokens.text.tertiary, marginTop: tokens.spacing.xl },
  heroDemotedValue: { fontSize: 17, lineHeight: 21, fontFamily: font.semibold, color: tokens.text.secondary, marginTop: 2 },
  heroStatusRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 },
  heroStatusDot: { width: 6, height: 6, borderRadius: 3 },
  heroStatus: { fontSize: tokens.typography.caption, lineHeight: tokens.typography.caption + 2, fontFamily: font.medium, color: tokens.text.secondary },
  heroStatsRow: { flexDirection: 'row', gap: tokens.spacing.sm, marginTop: tokens.spacing.lg },
  heroStatTile: {
    flex: 1, minWidth: 0,
    backgroundColor: hexToRgba(tokens.surface.white, 0.68),
    borderRadius: tokens.radius.lg,
    paddingHorizontal: 14, paddingVertical: 14,
    boxShadow: tokens.shadow.subtle,
  },
  heroTileHead: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.tight },
  heroTileIcon: {
    width: 36, height: 36, borderRadius: 18,
    backgroundColor: hexToRgba(tokens.accent.base, 0.10),
    alignItems: 'center', justifyContent: 'center',
  },
  heroStatLabel: textRole.blockLabel,
  heroTileValueRow: { flexDirection: 'row', alignItems: 'flex-start', gap: tokens.spacing.xs, marginTop: 14 },
  // Без tabular-nums: у Onest табличные цифры широкие и разреженные, суммы
  // выглядели набранными моноширинным шрифтом (0.9.93).
  heroStatValue: { ...textRole.blockValue, color: tokens.text.primary },
  heroTileShareRow: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.sm, marginTop: 10 },
  heroTileTrack: { flex: 1, height: 6, borderRadius: 3, overflow: 'hidden', backgroundColor: hexToRgba('#909497', 0.18) },
  heroTileFill: { height: '100%', borderRadius: 3, backgroundColor: tokens.semantic.positive },
  heroTileShareText: { ...textRole.pill, color: tokens.text.secondary },
  heroTileSub: {
    fontSize: tokens.typography.caption,
    lineHeight: tokens.typography.caption + 3,
    fontFamily: font.regular,
    color: tokens.text.tertiary,
    marginTop: 2,
  },
  // Шеврон центрируем по СТРОКЕ значения (её высота), а не по всему блоку:
  // в плитке с подстрочником центр блока уезжает вниз и шеврон едет с ним.
  heroTileChevron: { height: 24, alignItems: 'center', justifyContent: 'center' },
  // Тонирована акцентом, в отличие от белых плиток фактов над ней: плитки
  // сообщают состояние, а эта строка — единственное, что может потребовать
  // действия, и должна отличаться от них не только содержанием.
  heroEventFoot: {
    marginTop: tokens.spacing.md,
    paddingTop: tokens.spacing.tight,
    borderTopWidth: 1,
    borderTopColor: hexToRgba(tokens.semantic.warning, 0.22),
  },
  heroEventFootText: {
    fontSize: tokens.typography.caption,
    lineHeight: tokens.typography.caption + 3,
    fontFamily: font.medium,
    color: tokens.semantic.warning,
  },
  heroEventPill: {
    backgroundColor: hexToRgba(tokens.accent.base, 0.07),
    borderRadius: tokens.radius.lg,
    paddingHorizontal: 16, paddingVertical: 16,
    marginTop: tokens.spacing.sm,
  },
  heroEventPillAlert: { backgroundColor: hexToRgba(tokens.semantic.warning, 0.12) },
  heroEventRow: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.md },
  heroEventName: { ...textRole.rowTitle, fontFamily: font.semibold },
  heroEventOrg: { ...textRole.rowSubtitle, marginTop: 4 },
  heroEventAmount: textRole.rowAmount,
  heroEventAmountLabel: { ...textRole.rowSubtitle, marginTop: 4 },
  heroEventWhen: { alignItems: 'flex-end' },
  heroEventBottom: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 14,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255,255,255,0.9)',
  },
  heroEventWhenText: { ...textRole.rowSubtitle, flex: 1, color: tokens.text.secondary },
  heroEventWhenStrong: { fontFamily: font.semibold, color: tokens.text.primary },
  goalSliderClip: { marginHorizontal: -tokens.spacing.screenH, overflow: 'hidden' },
  goalTrack: { flexDirection: 'row' },
  goalSlidePage: { width: SLIDE_W, paddingHorizontal: tokens.spacing.screenH, paddingVertical: 14 },
  goalDotsWrap: { alignItems: 'center', marginTop: tokens.spacing.sm },
  // row-reverse + точки рендерятся в перевёрнутом порядке индексов (см. JSX) —
  // визуальный порядок остаётся 0..N слева направо, но стартовый край для
  // роста ширины у каждой точки становится правым, а не обеими сторонами.
  goalDots: { flexDirection: 'row-reverse', alignItems: 'center', gap: DOT_GAP },
  goalDotBase: { height: DOT_W, borderRadius: DOT_W / 2, backgroundColor: tokens.accent.base },
  goalEmptyRow: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.md },
  goalEmptyIcon: { width: 40, height: 40, borderRadius: 20, backgroundColor: hexToRgba(tokens.accent.base, 0.12), alignItems: 'center', justifyContent: 'center' },
  goalEmptyTitle: { fontSize: tokens.typography.label, fontFamily: font.semibold, color: tokens.text.primary },
  goalEmptyHint: { fontSize: tokens.typography.hint, fontFamily: font.regular, color: tokens.text.tertiary, marginTop: 2 },
});
