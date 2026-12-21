import React, { useMemo, useRef, useState } from 'react';
import { Dimensions, Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { TYPE_LABEL, PAYOUT_LABEL } from '@/domain/labels';
import Swipeable, { type SwipeableMethods } from 'react-native-gesture-handler/ReanimatedSwipeable';
import { openedSide } from '@/lib/swipe';
import { appAlert } from '@/lib/dialog';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MaterialCommunityIcons, MaterialIcons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import Svg, { Path } from 'react-native-svg';
import { ScreenBackground } from '@/components/ScreenBackground';
import { Card } from '@/components/Card';
import { OrgLogo } from '@/components/BankLogo';
import { SkylineBars } from '@/components/SkylineBars';
import { DepositChart, type DepositChartPoint } from '@/components/DepositChart';
import { useData } from '@/state/DataContext';
import { assetClosedDate, assetOutcome, assetValueSeries, assetTimeline, findAssetView, type AssetTimelineEntry } from '@/state/selectors';
import { assetTaxRows, type AssetTaxRow } from '@/state/taxYear';
import { findBank } from '@/domain/banks';
import type { Asset, CurrencyCode, FinancialInstrument } from '@/domain/types';
import { tokens, hexToRgba } from '@/theme';
import { boxShadow } from '@/theme/shadow';
import { formatMoney, formatPercent, formatPercentSigned } from '@/format';
import { formatDateShort, formatDateTiny, pluralDays } from '@/format/date';
import { AGENT_REGIME_FROM, accrualSeries, calculate, diffDays, isAgentYear, payoutBoundaryDates } from '@/calc';
import { uid } from '@/utils/id';
import { successBuzz, tapBuzz, warnBuzz } from '@/lib/haptics';
import { openPayoutSheet } from '@/lib/payoutSheet';
import { openDatePicker } from '@/lib/datePicker';
import { openActionSheet, type SheetAction } from '@/lib/actionSheet';
import { t } from '@/i18n';

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Иконка по типу инструмента — та же пара, что и в AssetRow/TypeCardsRow.
const ICON_BY_TYPE: Record<string, keyof typeof MaterialCommunityIcons.glyphMap> = {
  deposit: 'bank-outline',
  savings: 'piggy-bank-outline',
  bond: 'certificate-outline',
  dfa: 'chart-line',
};

// Герой лежит прямо на фоне, без карточки — график на всю ширину контента.
const HERO_GRAPH_WIDTH = Dimensions.get('window').width - tokens.spacing.screenH * 2;

export default function AssetScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { data, setAssetStatus, deleteAsset, updateAsset, addFreeCapitalEntry } = useData();

  const view = useMemo(
    () => findAssetView(data, id),
    [data, id],
  );
  // Мало и широко — скайлайн должен выглядеть слитными холмами, а не частоколом
  // тонких полосок (много точек на узкой ширине давало «тот же график, другой цвет»).
  const valueSeries = useMemo(() => assetValueSeries(data, id, 18), [data, id]);
  // График срочного вклада на весь срок (см. DepositChart). Один проход
  // accrualSeries по ~60 датам — calculate в цикле по дням нельзя (CLAUDE.md).
  const deposit = useMemo(() => {
    if (!view || view.asset.status !== 'active') return null;
    const { asset, instrument } = view;
    if (instrument.behavior !== 'term' || !asset.endDate) return null;
    return depositSeries(asset, instrument);
  }, [view]);
  // instrument+params обязательны: без них дельты в истории считаются наивно и
  // впитывают набежавшие проценты (см. balanceMovement в selectors).
  const baseTimeline = useMemo(
    () => (view ? assetTimeline(view.asset, view.instrument, data.params) : []),
    [view, data.params],
  );
  // Закрытый и активный — два разных экрана по смыслу: у закрытого итог, у
  // активного — жизнь. «Архивный» статус из старых данных показываем как
  // закрытый: для человека это одно и то же действие.
  const isClosed = view ? view.asset.status !== 'active' : false;
  const closedIso = view ? assetClosedDate(data, view.asset) : undefined;
  // Все деньги по активу — из одного места (см. assetOutcome): раньше деталка,
  // архив и диалог закрытия считали их каждый по-своему и расходились.
  // Годовые сегменты — есть только у срочного, срок которого выходит за год.
  const yearSegs = view?.derived.yearSegments;
  // Налог с 2027 года — по годам: что удержит банк и доля в общей доплате.
  const taxRows = useMemo(
    () => (view ? assetTaxRows(data, view.asset, view.instrument, closedIso) : []),
    [view, data, closedIso],
  );
  const outcome = useMemo(
    () => (view ? assetOutcome(view, data, closedIso ?? todayIso()) : undefined),
    [view, data, closedIso],
  );
  const oldTax = Math.max(0, (outcome?.tax ?? 0) - taxRows.reduce((sum, r) => sum + r.withheld + r.toPay, 0));
  // Закрытие — такое же событие жизни актива, как открытие, и в истории его
  // не хватало. Сумма — та, что вернулась на счёт (см. assetOutcome).
  const timeline = useMemo<AssetTimelineEntry[]>(
    () =>
      isClosed && closedIso && outcome
        ? [{ type: 'close', date: closedIso, amount: outcome.payout }, ...baseTimeline]
        : baseTimeline,
    [isClosed, closedIso, outcome, baseTimeline],
  );
  const [historyExpanded, setHistoryExpanded] = useState(false);

  const onDuplicate = () => {
    if (!id) return;
    appAlert('Дублировать актив?', 'Откроется копия с этими же параметрами — поменяйте что нужно перед сохранением.', [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Дублировать', onPress: () => router.push(`/asset/form?duplicateFrom=${id}`) },
    ]);
  };
  /**
   * Дату закрытия спрашиваем, а не берём момент нажатия: деньги могли уйти
   * раньше, чем ты дошёл до кнопки, и тогда история капитала завышается на
   * все дни между. Дефолт умный — у срочного вклада с прошедшим сроком это
   * дата окончания, иначе сегодня.
   */
  const askClosedDate = () => {
    if (!id || !view) return;
    const today = todayIso();
    const matured = view.asset.endDate && view.asset.endDate <= today ? view.asset.endDate : undefined;
    openDatePicker({
      title: 'Дата закрытия',
      value: matured ?? today,
      minDate: view.asset.openDate,
      maxDate: today,
      onPick: async (iso) => { await askReturnToFree(iso); },
    });
  };
  /**
   * Закрыли актив — деньги куда-то ушли. По умолчанию считаем, что вернулись
   * «в кошелёк» (свободные деньги), иначе капитал молча просаживается на всю
   * сумму и надо вручную догонять ленту в настройках. Сумму считаем НА ДАТУ
   * закрытия (не «сейчас»), и если налог держит банк — сразу за вычетом него,
   * потому что на руки пришло именно столько.
   */
  const askReturnToFree = async (closeIso: string) => {
    if (!id || !view) return;
    // Та же арифметика, что покажет потом «Итог» закрытого актива.
    const atClose = { ...view, derived: calculate(view.asset, view.instrument, data.params, closeIso, 0) };
    const payout = assetOutcome(atClose, data, closeIso).payout;
    const finish = async (toFree: boolean) => {
      await setAssetStatus(id, 'closed', closeIso);
      if (toFree && payout > 0) {
        await addFreeCapitalEntry({
          id: uid('fce-'),
          date: closeIso,
          amount: payout,
          currency: view.asset.currency,
          comment: `Закрытие: ${view.asset.title || view.instrument.name}`,
          createdAt: new Date().toISOString(),
        });
      }
      router.back();
    };
    if (payout <= 0) { await finish(false); return; }
    appAlert(
      'Вернуть деньги в свободные?',
      `${formatMoney(payout, { currency: view.asset.currency })} добавим в ленту свободных денег на ${formatDateShort(closeIso)}. Если вывел не себе, а сразу переложил — выбери «Не возвращать» и заведи новый актив.`,
      [
        { text: 'Не возвращать', onPress: () => { void finish(false); } },
        { text: 'Вернуть', onPress: () => { void finish(true); } },
      ],
    );
  };
  // «Закрыть» и «В архив» раньше были двумя кнопками, но для человека это
  // одно действие: всё закрытое и так уходит в архив. Остался один путь.
  const onClose = () => {
    if (!id) return;
    appAlert('Закрыть актив?', 'Уйдёт в архив и перестанет участвовать в текущем капитале.', [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Закрыть', onPress: askClosedDate },
    ]);
  };
  const onRestore = () => {
    if (!id) return;
    appAlert(
      'Вернуть в работу?',
      'Актив снова станет активным. Если при закрытии деньги ушли в свободные — ту запись в ленте удали вручную, иначе они посчитаются дважды.',
      [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Вернуть', onPress: async () => { await setAssetStatus(id, 'active'); successBuzz(); } },
      ],
    );
  };
  const onDelete = () => {
    if (!id) return;
    appAlert('Удалить актив?', 'Действие необратимо.', [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Удалить', style: 'destructive', onPress: async () => { await deleteAsset(id); router.back(); } },
    ]);
  };
  const onDeleteBalanceEntry = (entryId: string) => {
    if (!view) return;
    appAlert('Удалить операцию?', 'Действие необратимо.', [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Удалить',
        style: 'destructive',
        onPress: async () => {
          await updateAsset({
            ...view.asset,
            balanceAdjustments: (view.asset.balanceAdjustments ?? []).filter((a) => a.id !== entryId),
          });
        },
      },
    ]);
  };
  const onDeleteRateEntry = (entryId: string) => {
    if (!view) return;
    appAlert('Удалить изменение ставки?', 'Действие необратимо.', [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Удалить',
        style: 'destructive',
        onPress: async () => {
          await updateAsset({
            ...view.asset,
            rateAdjustments: (view.asset.rateAdjustments ?? []).filter((r) => r.id !== entryId),
          });
        },
      },
    ]);
  };

  if (!view) {
    return (
      <ScreenBackground>
        <View style={styles.center}>
          <Text style={styles.muted}>Актив не найден</Text>
        </View>
      </ScreenBackground>
    );
  }

  const { asset, instrument, organization, derived } = view;
  const cur = asset.currency;
  const isTerm = instrument.behavior === 'term';
  const payout = asset.payoutPeriod ?? instrument.payoutPeriod;
  const progress = Math.round((derived.termProgress ?? 0) * 100);

  // Чекпоинты выплат на полосе срока. Только у срочного с датой окончания:
  // у бессрочного нет конца, к которому их раскладывать. Ежедневная выплата и
  // выплата в конце срока дат не дают (payoutBoundaryDates пуст) — полоса
  // остаётся как была.
  const today = todayIso();
  const checkpoints: Checkpoint[] =
    isTerm && asset.endDate
      ? payoutBoundaryDates(asset, instrument, asset.endDate).map((d) => ({
          at: Math.min(1, Math.max(0, diffDays(asset.openDate, d) / Math.max(1, diffDays(asset.openDate, asset.endDate!)))),
          reached: d <= today,
          date: d,
        }))
      : [];
  // Ближайшая выплата — её подпись встаёт под полосу. Последний чекпоинт —
  // это конец срока, про него и так говорит плитка «придёт …».
  const nextIdx = checkpoints.findIndex((c) => !c.reached);
  const nextPayout =
    nextIdx >= 0 && nextIdx < checkpoints.length - 1
      ? (() => {
          const prev = nextIdx > 0 ? checkpoints[nextIdx - 1].date : asset.openDate;
          const [a, b] = accrualSeries(asset, instrument, [prev, checkpoints[nextIdx].date]);
          return { date: checkpoints[nextIdx].date, amount: Math.max(0, b.accrued - a.accrued) };
        })()
      : undefined;
  const bankUrl = findBank(organization.logo)?.url;
  // Накопительные счета — всегда живые деньги; срочные — только если явно разрешено пополнение/снятие.
  const canAdjustBalance = !isTerm || instrument.allowTopUp || instrument.allowPartialWithdraw;

  const openActions = () => {
    tapBuzz();
    const edit: SheetAction = {
      key: 'edit', label: 'Редактировать', subtitle: 'Сумма, ставка, даты и условия',
      icon: 'pencil-outline', onPress: () => router.push(`/asset/form?id=${asset.id}`),
    };
    const duplicate: SheetAction = {
      key: 'duplicate', label: 'Дублировать', subtitle: 'Копия с теми же параметрами',
      icon: 'content-copy', onPress: onDuplicate,
    };
    const remove: SheetAction = {
      key: 'delete', label: 'Удалить', subtitle: 'Навсегда, без архива',
      icon: 'trash-can-outline', danger: true, onPress: onDelete,
    };
    const actions: SheetAction[] = isClosed
      ? [
          edit,
          {
            key: 'restore', label: 'Вернуть в работу', subtitle: 'Снова станет активным',
            icon: 'backup-restore', onPress: onRestore,
          },
          duplicate,
          remove,
        ]
      : [
          edit,
          ...(isTerm
            ? [{
                key: 'extend', label: 'Продлить', subtitle: 'Поменять дату окончания',
                icon: 'autorenew', onPress: () => router.push(`/asset/form?id=${asset.id}`),
              }]
            : []),
          duplicate,
          {
            key: 'close', label: 'Закрыть', subtitle: 'Уйдёт в архив, деньги можно вернуть в свободные',
            icon: 'check-circle-outline', onPress: onClose,
          },
          remove,
        ];
    openActionSheet({ title: instrument.name, actions });
  };

  return (
    <ScreenBackground>
      <ScrollView
        contentContainerStyle={{
          paddingTop: insets.top + tokens.spacing.xl,
          paddingHorizontal: tokens.spacing.screenH,
          paddingBottom: insets.bottom + tokens.spacing.xxl,
        }}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.topRow}>
          <Pressable onPress={() => router.back()} hitSlop={12}>
            <MaterialIcons name="arrow-back-ios-new" size={20} color={tokens.text.primary} />
          </Pressable>
          {/* Все действия с активом — в одном шите за шестерёнкой, а не рядом
              кнопок внизу экрана: до них надо было доскроллить, и половина
              подписей не влезала («Дублирова…»). */}
          <Pressable style={styles.editBtn} onPress={openActions} hitSlop={8}>
            <MaterialCommunityIcons name="cog-outline" size={22} color={tokens.text.secondary} />
          </Pressable>
        </View>

        {/* Название с иконкой банка. Закрытость читается по замку у названия
            и по «Итогу» ниже — лого остаётся полноцветным, это всё ещё банк. */}
        <View style={styles.titleRow}>
          <OrgLogo
            color={organization.color}
            logo={organization.logo}
            imageUri={organization.customImageUri}
            size={44}
            radius={16}
            variant="solid"
            fallbackIcon={ICON_BY_TYPE[instrument.typeId]}
          />
          <View style={{ flex: 1 }}>
            <View style={styles.nameRow}>
              <Text style={styles.name} numberOfLines={1}>{instrument.name}</Text>
              {isClosed ? (
                <MaterialCommunityIcons name="lock-outline" size={20} color={tokens.text.tertiary} />
              ) : null}
            </View>
            <Text style={styles.subtitle} numberOfLines={1}>
              {organization.name}{asset.title ? ` · ${asset.title}` : ''}
            </Text>
          </View>
        </View>

        {/* У активного под чипами сразу герой на фоне — зазор 10; у закрытого
            ниже карточка «Итог», ей нужен обычный отступ. */}
        <View style={[styles.pillRow, !isClosed && styles.pillRowTight]}>
          <View style={styles.pill}><Text style={styles.pillText}>{TYPE_LABEL[instrument.typeId] ?? instrument.typeId}</Text></View>
          {payout ? (
            <View style={styles.pill}><Text style={styles.pillText}>{PAYOUT_LABEL[payout] ?? payout}</Text></View>
          ) : null}
          {cur !== 'RUB' ? (
            <View style={styles.pill}><Text style={styles.pillText}>{cur}</Text></View>
          ) : null}
        </View>

        {/* Герой — прямо на фоне экрана, без своей карточки, как «Мой капитал»
            в аналитике: сумма, ставка, прогресс срока и график. Карточками
            остаются блоки ниже — так главное число не выглядит «ещё одним
            блоком» среди прочих. */}
        {!isClosed ? (
          <View style={styles.heroOpen}>
            <View style={styles.heroTop}>
              <Pressable
                style={{ flex: 1 }}
                disabled={!canAdjustBalance}
                onPress={() => router.push(`/asset/balance-adjust?id=${asset.id}`)}
              >
                <Text style={styles.heroLabel}>{isTerm ? 'Сумма вклада' : 'На счёте'}</Text>
                <Text style={styles.heroAmount} numberOfLines={1} adjustsFontSizeToFit>
                  {formatMoney(isTerm ? asset.amount : derived.currentValue, { currency: cur, kopecks: 'hide' })}
                </Text>
              </Pressable>
              <Pressable style={[styles.rateBadge, styles.rateBadgeOnBg]} onPress={() => router.push(`/asset/rate-adjust?id=${asset.id}`)}>
                <Text style={styles.rateValue}>{formatPercent(derived.currentRate)}</Text>
                <View style={styles.ratePremiumRow}>
                  <MaterialCommunityIcons
                    name={derived.premiumToKeyRate >= 0 ? 'arrow-up' : 'arrow-down'}
                    size={11}
                    color={derived.premiumToKeyRate >= 0 ? tokens.semantic.positive : tokens.semantic.negative}
                  />
                  <Text style={styles.ratePremium}>
                    {formatPercentSigned(derived.premiumToKeyRate)} {t.asset.toKeyRate}
                  </Text>
                </View>
              </Pressable>
            </View>

            {deposit ? (
              <View style={styles.heroGraphWrap}>
                <DepositChart
                  points={deposit.points}
                  todayIndex={deposit.todayIndex}
                  width={HERO_GRAPH_WIDTH}
                  currency={cur}
                />
              </View>
            ) : valueSeries.length >= 2 ? (
              <View style={styles.heroGraphWrap}>
                {/* minSpanRatio: чтобы заполнить график, нужно изменение хотя бы
                    на 2% от баланса. Иначе счёт, выросший на 699 ₽ из миллиона,
                    рисовался лестницей до неба — ровно как счёт, с которого сняли
                    100 000, и рядом два актива читались наоборот. */}
                <SkylineBars data={valueSeries} width={HERO_GRAPH_WIDTH} height={76} color={tokens.accent.base} gap={0} minSpanRatio={0.02} />
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Плашка решения — только у ЖИВОГО актива с вышедшим сроком. У
            закрытого решение уже принято, спрашивать «что дальше» нечего. */}
        {!isClosed && isTerm && progress >= 100 ? (
          <View style={styles.maturedBanner}>
            <View style={styles.maturedBannerTop}>
              <MaterialCommunityIcons name="alert-circle-outline" size={18} color={tokens.semantic.warning} />
              <Text style={styles.maturedBannerTitle}>Срок истёк — что дальше?</Text>
            </View>
            <View style={styles.maturedBannerActions}>
              <Pressable style={styles.maturedActionBtn} onPress={() => router.push(`/asset/form?id=${asset.id}`)}>
                <MaterialCommunityIcons name="autorenew" size={16} color={tokens.accent.base} />
                <Text style={styles.maturedActionText}>Продлить</Text>
              </Pressable>
              <Pressable style={styles.maturedActionBtn} onPress={onClose}>
                <MaterialCommunityIcons name="check-circle-outline" size={16} color={tokens.accent.base} />
                <Text style={styles.maturedActionText}>Закрыть</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {outcome && !isClosed ? (
          // «Доход» — живой актив. Одно крупное число как акцент (сколько уже
          // заработано), дневной доход — чипом у заголовка, прогнозы плитками.
          // Строки «подпись — значение» одинакового веса читались как отчёт
          // из бухгалтерии: всё важно одинаково, значит не важно ничего.
          <Card style={styles.finCard}>
            <View style={styles.blockHead}>
              {/* «Заработано», а не «Доход на сегодня»: второе читалось как доход
                  ЗА сегодня. Период — в подписи под числом. */}
              <Text style={[styles.finTitle, { marginBottom: 0 }]}>Заработано</Text>
              {derived.incomePerDay > 0 ? (
                <View style={styles.dayChip}>
                  <Text style={styles.dayChipText}>+{formatMoney(derived.incomePerDay, { currency: cur, kopecks: 'hide' })}{t.common.perDay}</Text>
                </View>
              ) : null}
            </View>
            {/* «На сегодня» — в заголовке, период — под числом тем же видом, что
                у закрытого: «откуда → докуда · сколько дней». Отдельная строка
                над суммой была лишней: заголовок и так говорит, что это. */}
            {/* «+» — это доход, а не сумма на счёте: плюс у дохода и прогноза
                дохода, без плюса — у фактических сумм (на счёте, придёт). */}
            <Text style={[styles.incomeValue, styles.bigValuePositive]} numberOfLines={1} adjustsFontSizeToFit>
              {outcome.earned >= 0 ? '+' : ''}{formatMoney(outcome.earned, { currency: cur, kopecks: 'hide' })}
            </Text>
            {/* Дата открытия теперь на полосе ниже — тут только длительность. */}
            <Text style={styles.bigCaption}>за {outcome.days} {pluralDays(outcome.days)}</Text>

            <LifeBar
              color={organization.color}
              openDate={asset.openDate}
              endDate={isTerm ? asset.endDate : undefined}
              progress={isTerm && asset.endDate ? (derived.termProgress ?? 0) : undefined}
              checkpoints={checkpoints}
              nextAmount={nextPayout ? `+${formatMoney(nextPayout.amount, { currency: cur, kopecks: 'hide' })}` : undefined}
              topRight={
                isTerm && asset.endDate
                  ? progress >= 100
                    ? 'срок истёк'
                    : derived.daysRemaining !== undefined
                      ? `${derived.daysRemaining} ${pluralDays(derived.daysRemaining)}`
                      : undefined
                  : undefined
              }
            />

            {isTerm && outcome.termIncome !== undefined && outcome.atMaturity !== undefined ? (
              <View style={styles.tilesRow}>
                <MiniTile
                  label="за весь срок"
                  value={`+${formatMoney(outcome.termIncome, { currency: cur, kopecks: 'hide' })}`}
                />
                <MiniTile
                  label={asset.endDate ? `придёт ${formatDateShort(asset.endDate)}` : 'придёт в конце'}
                  value={formatMoney(outcome.atMaturity, { currency: cur, kopecks: 'hide' })}
                  tone="brand"
                />
              </View>
            ) : (
              <View style={styles.tilesRow}>
                <MiniTile
                  label="~ за месяц"
                  value={`+${formatMoney(derived.forecastNextMonth ?? 0, { currency: cur, kopecks: 'hide' })}`}
                />
                <MiniTile
                  label="~ за год"
                  value={`+${formatMoney(derived.forecastNextYear ?? 0, { currency: cur, kopecks: 'hide' })}`}
                />
              </View>
            )}

            {/* Срок через Новый год: доход и налог — по календарным годам, потому
                что налог платится за год и откладывать на него надо по годам.
                «придёт» выше остаётся одной суммой — там человек ждёт одно число. */}
            {isTerm && yearSegs ? (
              <Text style={styles.yearSplit} numberOfLines={1} adjustsFontSizeToFit>
                ~ {yearSegs.map((seg) => `в ${seg.year}: ${formatMoney(seg.income, { currency: cur, kopecks: 'hide' })}`).join(' · ')}
              </Text>
            ) : null}

            {isTerm && yearSegs ? (
              yearSegs.filter((seg) => !isAgentYear(seg.year)).map((seg, i) => (
                <TaxLine
                  key={seg.year}
                  amount={formatMoney(seg.tax ?? 0, { currency: cur, kopecks: 'hide' })}
                  approx
                  period={`за ${seg.year}`}
                  who={
                    (asset.taxWithheldByBank ? 'удержит площадка' : 'по уведомлению ФНС')
                    + (seg.limitByCurrentRate ? ' · ~ по текущей ставке' : '')
                  }
                  extra={i === 0 && outcome.taxPaid > 0 ? `Уже удержано ${formatMoney(outcome.taxPaid, { currency: cur, kopecks: 'hide' })}` : undefined}
                />
              ))
            ) : taxRows.length > 0 ? null : (
            <TaxLine
              amount={formatMoney(
                isTerm && outcome.termTax !== undefined ? outcome.termTax : Math.max(0, outcome.tax - outcome.taxPaid),
                { currency: cur, kopecks: 'hide' },
              )}
              approx
              // За какой срок налог — вслух: у вклада он за весь срок (вместе с
              // «придёт» ниже по смыслу), у накопительного — с уже заработанного.
              period={isTerm && outcome.termTax !== undefined ? 'за весь срок' : `за ${outcome.days} ${pluralDays(outcome.days)}`}
              who={outcome.withheld ? 'удержит площадка' : 'по уведомлению ФНС'}
              extra={outcome.taxPaid > 0 ? `Уже удержано ${formatMoney(outcome.taxPaid, { currency: cur, kopecks: 'hide' })}` : undefined}
            />
            )}
            <AgentTaxLines
              rows={taxRows}
              currency={cur}
              paid={yearSegs?.some((seg) => !isAgentYear(seg.year)) ? 0 : outcome.taxPaid}
            />
          </Card>
        ) : null}

        {outcome && isClosed ? (
          // «Итог» — закрытый актив. Акцент — сколько вернулось, под ним из
          // чего сложилось, внизу срок и ставка чипами. Ни ставки к КС, ни
          // дохода в день, ни прогнозов — только то, что уже произошло.
          <Card style={styles.finCard}>
            <Text style={styles.finTitle}>Итог</Text>
            {/* Ставка — своим шильдиком справа, как у активного актива: так её
                находишь глазом там же, где привык. Без сравнения с КС — для
                закрытого оно про сегодняшний день, а не про его жизнь. */}
            <View style={styles.heroTop}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.bigValue} numberOfLines={1} adjustsFontSizeToFit>
                  {formatMoney(outcome.payout, { currency: cur, kopecks: 'hide' })}
                </Text>
                <Text style={styles.bigCaption}>
                  вернулось на счёт{closedIso ? ` ${formatDateShort(closedIso)}` : ''}
                </Text>
              </View>
              <View style={styles.rateBadge}>
                <Text style={styles.rateValue}>{formatPercent(derived.currentRate)}</Text>
                <Text style={styles.rateCaption}>ставка</Text>
              </View>
            </View>

            {/* Та же полоса, что у живого актива, только прожитая целиком: от
                открытия до закрытия, посередине — сколько он проработал. */}
            <LifeBar
              color={organization.color}
              openDate={asset.openDate}
              endDate={closedIso ?? asset.endDate ?? asset.openDate}
              progress={1}
              topRight={`${outcome.days} ${pluralDays(outcome.days)}`}
            />

            <View style={styles.tilesRow}>
              <MiniTile label="вложено" value={formatMoney(outcome.invested, { currency: cur, kopecks: 'hide' })} />
              <MiniTile
                label="заработано"
                value={`+${formatMoney(outcome.earned, { currency: cur, kopecks: 'hide' })}`}
                tone="positive"
                accent
              />
            </View>

            {/* Вклад, который платил и до, и после Нового 2027 года: старые годы
                одной строкой, новые — по годам. */}
            {taxRows.length === 0 || oldTax >= 1 ? (
              <TaxLine
                amount={formatMoney(oldTax, { currency: cur, kopecks: 'hide' })}
                period={taxRows.length === 0 ? 'за срок' : `до ${AGENT_REGIME_FROM} года`}
                who={asset.taxWithheldByBank ? 'удержан площадкой' : 'по уведомлению ФНС'}
              />
            ) : null}
            <AgentTaxLines rows={taxRows} currency={cur} paid={0} />

          </Card>
        ) : null}

        {/* История — сумма и ставка меняются независимо, но на карточке
            актива удобнее видеть одной лентой, а не в 2 разных экранах.
            Дата открытия — тоже событие истории, поэтому виджет есть всегда. */}
        <Card style={[styles.finCard, styles.historyCard]} padded={false}>
          <View style={styles.historyHeader}>
            <Text style={[styles.finTitle, { marginBottom: 0 }]}>История</Text>
          </View>
          {(historyExpanded ? timeline : timeline.slice(0, 5)).map((entry, i, arr) => (
            <TimelineRow
              key={entry.id ?? entry.type}
              entry={entry}
              isLast={i === arr.length - 1}
              currency={cur}
              onEdit={() => {
                if (entry.type === 'balance') router.push(`/asset/balance-adjust?id=${asset.id}`);
                else if (entry.type === 'rate') router.push(`/asset/rate-adjust?id=${asset.id}`);
              }}
              onDelete={() => {
                if (!entry.id) return;
                if (entry.type === 'balance') onDeleteBalanceEntry(entry.id);
                else if (entry.type === 'rate') onDeleteRateEntry(entry.id);
              }}
              onOpenPayout={() => openPayoutSheet([{ assetId: asset.id, date: entry.date }])}
            />
          ))}
          {timeline.length > 5 ? (
            <Pressable style={styles.historyMore} onPress={() => setHistoryExpanded((v) => !v)} hitSlop={8}>
              <Text style={styles.historyMoreText}>
                {historyExpanded ? 'Свернуть' : `Показать ещё ${timeline.length - 5}`}
              </Text>
              <MaterialIcons
                name={historyExpanded ? 'expand-less' : 'expand-more'}
                size={18}
                color={tokens.accent.base}
              />
            </Pressable>
          ) : null}
        </Card>

        {/* Переход в приложение/на сайт банка */}
        {bankUrl ? (
          <Pressable onPress={() => Linking.openURL(bankUrl).catch(() => {})} style={({ pressed }) => pressed && { opacity: 0.7 }}>
            <Card style={styles.bankCard}>
              <View style={styles.bankRow}>
                <OrgLogo
                  color={organization.color}
                  logo={organization.logo}
                  imageUri={organization.customImageUri}
                  size={36}
                  radius={12}
                  fallbackIcon={ICON_BY_TYPE[instrument.typeId]}
                />
                <View style={{ flex: 1 }}>
                  <Text style={styles.bankName} numberOfLines={1}>{organization.name}</Text>
                  <Text style={styles.bankHint} numberOfLines={1}>Приложение банка</Text>
                </View>
                <View style={styles.bankOpen}>
                  <Text style={styles.bankOpenText}>Открыть</Text>
                  <MaterialIcons name="chevron-right" size={16} color={tokens.accent.base} />
                </View>
              </View>
            </Card>
          </Pressable>
        ) : null}

      </ScrollView>
    </ScreenBackground>
  );
}

/**
 * Плитка прогноза/составляющей. Цвета — по правилу, уже принятому в аналитике:
 * зелёным только ФАКТ (заработанное), прогноз — нейтральным. `brand` — синий
 * акцент для ключевой прогнозной суммы («придёт»), `accent` + positive —
 * зелёная подложка для фактического заработка у закрытого актива.
 */
function MiniTile({
  label,
  value,
  tone,
  accent,
}: {
  label: string;
  value: string;
  tone?: 'positive' | 'brand';
  accent?: boolean;
}) {
  return (
    <View style={[styles.tile, accent && styles.tileAccent, tone === 'brand' && styles.tileBrand]}>
      <Text style={styles.tileLabel} numberOfLines={1}>{label}</Text>
      <Text
        style={[styles.tileValue, tone === 'positive' && styles.tileValuePositive, tone === 'brand' && styles.tileValueBrand]}
        numberOfLines={1}
        adjustsFontSizeToFit
        minimumFontScale={0.75}
      >
        {value}
      </Text>
    </View>
  );
}

/**
 * Ряд для графика вклада: ~60 равных шагов по сроку плюс ровно «сегодня».
 *
 * Значение — тело плюс ВСЁ начисленное, то есть та же величина, что в плитке
 * «придёт» в конце срока. Без капитализации проценты уходят на карту, и сумма
 * на самом вкладе не растёт, — но график про то, сколько вклад принёс, а не
 * про остаток: иначе это была бы горизонтальная линия на весь экран. С
 * капитализацией начисленное уже сидит в теле — берём его, а не складываем
 * второй раз.
 */
function depositSeries(
  asset: Asset,
  instrument: FinancialInstrument,
): { points: DepositChartPoint[]; todayIndex: number } | null {
  const end = asset.endDate;
  if (!end) return null;
  const total = diffDays(asset.openDate, end);
  if (total <= 0) return null;
  const today = todayIso();
  const [oy, om, od] = asset.openDate.split('-').map(Number);
  const iso = (k: number) => {
    const d = new Date(oy, om - 1, od + k);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const STEPS = Math.min(total, 60);
  const set = new Set<string>();
  for (let i = 0; i <= STEPS; i++) set.add(iso(Math.round((i / STEPS) * total)));
  // «Сегодня» — точно, а не ближайший шаг: точка на линии должна совпадать
  // с «на сегодня» в карточке ниже.
  const todayClamped = today < asset.openDate ? asset.openDate : today > end ? end : today;
  set.add(todayClamped);
  const dates = [...set].sort();
  const capitalize = (asset.capitalization ?? instrument.capitalization ?? 'none') === 'capitalize';
  const series = accrualSeries(asset, instrument, dates);
  return {
    points: dates.map((d, i) => ({
      iso: d,
      value: capitalize ? series[i].balanceNow : series[i].balanceNow + series[i].accrued,
    })),
    todayIndex: dates.indexOf(todayClamped),
  };
}

/** Выплата процентов на полосе срока (см. LifeBar). */
interface Checkpoint {
  /** 0..1 — место на полосе срока. */
  at: number;
  /** Выплата уже прошла — треугольник горит цветом банка. */
  reached: boolean;
  date: string;
}


/** Дальше этого пилюли и треугольники слипаются — одна полоса с рисками. */
const MAX_SEGMENTS = 24;
/** Зазор между пилюлями периодов. Концы пилюль скруглены до полукруга, поэтому
 *  стык читается и при совсем узком зазоре. */
const SEG_GAP = 2;

/**
 * Полоса жизни актива — один язык для всех состояний.
 *
 * Срочный вклад с выплатами нарезан на ПЕРИОДЫ: каждая выплата — своя пилюля,
 * они заполняются по очереди, как раньше одна. Над стыками — скруглённые
 * треугольники выплат: серые, пока выплата впереди, и цветом банка, когда она
 * пришла. Конец срока — флажок, а не ещё один треугольник: финиш и
 * промежуточная выплата не должны выглядеть одинаково.
 *
 * Сверху — то, что про БУДУЩЕЕ: сумма над ближайшим треугольником и число
 * дней до конца справа, у флажка — слово «осталось» там лишнее. Снизу — только календарь, все даты в одном коротком формате.
 *
 * Бессрочный: полоса статичная, гаснет к «∞» — конца нет.
 */
function LifeBar({
  color,
  openDate,
  endDate,
  progress,
  topRight,
  checkpoints = [],
  nextAmount,
}: {
  color: string;
  openDate: string;
  /** ISO окончания/закрытия. Нет — бессрочный, справа «∞». */
  endDate?: string;
  /** 0..1 — заполнение. Нет — бессрочный: статичная полоса с затуханием. */
  progress?: number;
  /** Над полосой справа, у флажка: дней до конца / сколько проработал. */
  topRight?: string;
  /** Выплаты процентов по сроку (см. Checkpoint). */
  checkpoints?: Checkpoint[];
  /** Сумма ближайшей выплаты — подписью над её треугольником. */
  nextAmount?: string;
}) {
  const [w, setW] = useState(0);
  const grey = hexToRgba(tokens.text.tertiary, 0.55);

  // Последняя выплата обычно совпадает с концом срока — её место у флажка.
  const inner = checkpoints.filter((c) => c.at < 0.999);
  const segmented = progress !== undefined && inner.length > 0 && inner.length < MAX_SEGMENTS;
  const ticks = progress !== undefined && inner.length >= MAX_SEGMENTS;
  const bounds = segmented ? [0, ...inner.map((c) => c.at), 1] : [0, 1];
  const n = bounds.length - 1;
  // Середина зазора между пилюлями k и k+1 — туда и ставим треугольник.
  const usable = w - (n - 1) * SEG_GAP;
  const xAt = (k: number) => usable * bounds[k] + (k - 1) * SEG_GAP + SEG_GAP / 2;

  const nextK = segmented ? inner.findIndex((c) => !c.reached) : -1;
  const nextX = nextK >= 0 ? xAt(nextK + 1) : undefined;
  const nextDate = nextK >= 0 ? inner[nextK].date : undefined;

  // Подписи сверху не должны наезжать друг на друга, снизу — на края.
  // Ширина — оценкой по символам: мерить каждую подпись ради этого избыточно.
  const textW = (t: string) => t.length * 6.6 + 4;
  const amountW = nextAmount ? textW(nextAmount) : 0;
  const amountLeft = nextX !== undefined ? Math.min(Math.max(0, nextX - amountW / 2), w - amountW) : 0;
  const showAmount = w > 0 && !!nextAmount && nextX !== undefined;
  const showTopRight = !!topRight && (!showAmount || amountLeft + amountW < w - textW(topRight) - 8);
  const startLabel = formatDateTiny(openDate);
  const endLabel = endDate ? formatDateTiny(endDate) : undefined;
  const midLabel = nextDate ? formatDateTiny(nextDate) : undefined;
  const midW = midLabel ? textW(midLabel) : 0;
  const midLeft = nextX !== undefined ? nextX - midW / 2 : 0;
  const showMid =
    w > 0 &&
    !!midLabel &&
    midLeft > textW(startLabel) + 6 &&
    midLeft + midW < w - (endLabel ? textW(endLabel) : 16) - 6;

  return (
    <View style={styles.lifeWrap} onLayout={(e) => setW(e.nativeEvent.layout.width)}>
      {progress !== undefined ? (
        <>
          <View style={styles.lifeTop}>
            {showAmount ? (
              <Text style={[styles.lifeAmount, { left: amountLeft, width: amountW }]} numberOfLines={1}>
                {nextAmount}
              </Text>
            ) : null}
            {showTopRight ? (
              <Text style={styles.lifeRemain} numberOfLines={1}>
                {topRight}
              </Text>
            ) : null}
          </View>
          <View style={styles.lifeMarks}>
            {w > 0 && segmented
              ? inner.map((c, i) => (
                  <View key={c.date} style={[styles.lifeTriangle, { left: xAt(i + 1) - 6 }]}>
                    <Triangle color={c.reached ? color : grey} />
                  </View>
                ))
              : null}
            {ticks
              ? inner.map((c) => (
                  <View
                    key={c.date}
                    style={[styles.cpTick, { left: `${c.at * 100}%`, backgroundColor: c.reached ? color : grey }]}
                  />
                ))
              : null}
            <MaterialCommunityIcons
              name="flag-variant"
              size={14}
              color={progress >= 1 ? color : grey}
              style={styles.lifeFinish}
            />
          </View>
          <View style={styles.lifeSegments}>
            {Array.from({ length: n }, (_, k) => {
              const a = bounds[k];
              const b = bounds[k + 1];
              const fill = Math.min(1, Math.max(0, (progress - a) / Math.max(1e-9, b - a)));
              return (
                <View key={k} style={[styles.lifeTrack, { flex: b - a, backgroundColor: hexToRgba(color, 0.14) }]}>
                  <View style={[styles.lifeFill, { width: `${fill * 100}%`, backgroundColor: color }]} />
                </View>
              );
            })}
          </View>
        </>
      ) : (
        <LinearGradient
          colors={[hexToRgba(color, 0.6), hexToRgba(color, 0)]}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 0 }}
          style={styles.lifeTrack}
        />
      )}
      <View style={styles.lifeLabels}>
        <Text style={styles.lifeEdge} numberOfLines={1}>{startLabel}</Text>
        {showMid ? (
          <Text style={[styles.lifeEdge, styles.lifeMid, { left: midLeft, width: midW }]} numberOfLines={1}>
            {midLabel}
          </Text>
        ) : null}
        <View style={{ flex: 1 }} />
        {endLabel ? (
          <Text style={[styles.lifeEdge, styles.lifeEdgeRight]} numberOfLines={1}>{endLabel}</Text>
        ) : (
          <Text style={styles.lifeInfinity}>∞</Text>
        )}
      </View>
    </View>
  );
}

/** Треугольник выплаты остриём вниз — скруглённый: острых углов в приложении нет. */
function Triangle({ color }: { color: string }) {
  return (
    <Svg width={12} height={10} viewBox="0 0 12 10">
      <Path d="M2.5 2 L9.5 2 L6 8 Z" fill={color} stroke={color} strokeWidth={2.6} strokeLinejoin="round" />
    </Svg>
  );
}

/** Налог лет с 2027-го: удержание банка и, если есть, доля в доплате ФНС. */
function AgentTaxLines({ rows, currency, paid }: { rows: AssetTaxRow[]; currency: CurrencyCode; paid: number }) {
  const money = (v: number) => formatMoney(v, { currency, kopecks: 'hide' });
  return (
    <>
      {rows.map((r, i) => {
        const holder = r.platform ? 'площадка' : 'банк';
        const verb = r.done ? (r.platform ? 'удержала' : 'удержал') : 'удержит';
        const free = !r.platform && r.withheld < 1 && r.toPay < 1;
        const hint = !r.done && r.limitEstimated && !r.platform ? ' · ~ по текущей ставке' : '';
        return (
          <React.Fragment key={r.year}>
            {free || r.withheld >= 1 || r.platform ? (
              <TaxLine
                amount={money(r.withheld)}
                approx={!r.done}
                period={`за ${r.year}`}
                who={(free ? 'в пределах лимита' : `${verb} ${holder}`) + hint}
                extra={i === 0 && paid > 0 ? `Уже удержано ${money(paid)}` : undefined}
              />
            ) : null}
            {r.toPay >= 1 ? (
              <TaxLine
                title={`Доплата за ${r.year}`}
                amount={money(r.toPay)}
                approx
                who={`доля в общей доплате до 1 декабря ${r.year + 1}`}
              />
            ) : null}
          </React.Fragment>
        );
      })}
    </>
  );
}

/** Налог — строкой с иконкой: сумма и КТО платит, а не предложением оранжевым текстом. */
function TaxLine({
  title,
  amount,
  who,
  approx,
  period,
  extra,
}: {
  title?: string;
  amount: string;
  who: string;
  approx?: boolean;
  period?: string;
  extra?: string;
}) {
  // Сумма — справа, как у остальных чисел карточки, а не внутри предложения:
  // фразу «~ Налог 435 ₽ за весь срок · по уведомлению ФНС» глаз читал целиком,
  // чтобы найти число. «~» — прямо у суммы, но тоном прогноза, чтобы само
  // число оставалось чистым.
  return (
    <View style={styles.taxLine}>
      <View style={styles.taxIcon}>
        <MaterialCommunityIcons name="percent" size={13} color={tokens.value.tax} />
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={styles.taxTitle} numberOfLines={1}>{title ?? `Налог${period ? ` ${period}` : ''}`}</Text>
        <Text style={styles.taxWho} numberOfLines={1}>{who}</Text>
        {extra ? <Text style={styles.taxExtra}>{extra}</Text> : null}
      </View>
      <Text style={styles.taxValue} numberOfLines={1}>
        {approx ? <Text style={styles.taxApprox}>~ </Text> : null}
        {amount}
      </Text>
    </View>
  );
}

function TimelineRow({
  entry,
  isLast,
  currency,
  onEdit,
  onDelete,
  onOpenPayout,
}: {
  entry: AssetTimelineEntry;
  isLast: boolean;
  currency: CurrencyCode;
  onEdit: () => void;
  onDelete: () => void;
  onOpenPayout: () => void;
}) {
  const swipeRef = useRef<SwipeableMethods>(null);
  const isBalance = entry.type === 'balance';
  const isRate = entry.type === 'rate';
  // Выплата процентов — такое же движение денег, как пополнение или снятие:
  // в кошелёк они уходят ровно так же, как снятая вручную сумма. Поэтому и
  // рисуется она как движение, а не особым видом записи.
  const isPayout = entry.type === 'payout';
  const isMoney = isBalance || isPayout;
  const isUp = isPayout
    ? entry.payoutAction === 'keep'
    : isBalance ? (entry.amountDelta ?? 0) >= 0 : (entry.rateDelta ?? 0) >= 0;

  const isClose = entry.type === 'close';
  const icon = isClose ? 'check-circle-outline' : entry.type === 'open' ? 'flag-outline' : entry.isCorrection ? 'wrench-outline' : isMoney ? (isUp ? 'arrow-up' : 'arrow-down') : isUp ? 'trending-up' : 'trending-down';
  const iconStyle = isClose || entry.type === 'open' ? styles.histIconOpen : entry.isCorrection ? styles.histIconCorrection : isUp ? styles.histIconUp : styles.histIconDown;
  const iconColor = isClose || entry.type === 'open' ? tokens.accent.base : entry.isCorrection ? tokens.category.dfa : isUp ? tokens.semantic.positive : tokens.semantic.negative;

  const sub = (isPayout
    ? (entry.payoutAction === 'wallet' ? 'Проценты в кошелёк' : 'Проценты на счёт')
    : isClose
    ? 'Закрытие'
    : entry.type === 'open'
    ? 'Открытие'
    : entry.isCorrection
      ? (entry.comment || 'Исправление под факт банка')
      : entry.comment || (isBalance ? (isUp ? 'Пополнение' : entry.withdrawalKind === 'interest' ? 'Вывод процентов' : 'Снятие') : 'Изменение ставки'))
    + (entry.taxWithheld ? ` · налог ${formatMoney(entry.taxWithheld, { currency, kopecks: 'hide' })}` : '');

  const row = (
    <View style={[styles.histRow, !isLast && styles.rowDivider]}>
      <View style={[styles.histIcon, iconStyle]}>
        <MaterialCommunityIcons name={icon} size={16} color={iconColor} />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.histDate}>{formatDateShort(entry.date)}</Text>
        <Text style={styles.histSub} numberOfLines={1}>{sub}</Text>
      </View>
      <View style={{ alignItems: 'flex-end' }}>
        {isClose ? (
          <Text style={styles.histBalance}>{formatMoney(entry.amount ?? 0, { currency, kopecks: 'hide' })}</Text>
        ) : entry.type === 'open' ? (
          <Text style={styles.histBalance}>
            {formatMoney(entry.amount ?? 0, { currency })} · {formatPercent(entry.rate ?? 0)}
          </Text>
        ) : isMoney ? (
          <>
            <Text style={[styles.histDelta, isUp ? styles.histDeltaUp : styles.histDeltaDown]}>
              {isUp ? '+' : '−'}{formatMoney(Math.abs(entry.amountDelta ?? 0), { currency })}
            </Text>
            <Text style={styles.histBalance}>{formatMoney(entry.amount ?? 0, { currency, kopecks: 'hide' })}</Text>
          </>
        ) : (
          <>
            <Text style={[styles.histDelta, isUp ? styles.histDeltaUp : styles.histDeltaDown]}>
              {isUp ? '+' : '−'}{formatPercent(Math.abs(entry.rateDelta ?? 0))}
            </Text>
            <Text style={styles.histBalance}>{formatPercent(entry.rate ?? 0)}</Text>
          </>
        )}
      </View>
    </View>
  );

  // Выплата правится не свайпом, а тем же шитом, где принималось решение:
  // «оставить» можно передумать, пока деньги не ушли в кошелёк.
  if (isPayout) {
    return (
      <Pressable onPress={onOpenPayout} style={({ pressed }) => pressed && { opacity: 0.6 }}>
        {row}
      </Pressable>
    );
  }
  // Открытие и закрытие — факты жизни актива, а не операции: не правятся свайпом.
  if (entry.type === 'open' || isClose) return row;
  return (
    <Swipeable
      ref={swipeRef}
      overshootLeft={false}
      overshootRight={false}
      friction={1.7}
      leftThreshold={72}
      rightThreshold={72}
      onSwipeableWillOpen={(drag) => {
        const side = openedSide(drag);
        swipeRef.current?.close();
        if (side === 'left') { tapBuzz(); onEdit(); }
        else { warnBuzz(); onDelete(); }
      }}
      renderLeftActions={() => (
        <View style={styles.swipeHint}>
          <View style={[styles.swipeHintBox, { backgroundColor: hexToRgba(tokens.accent.base, 0.14) }]}>
            <MaterialCommunityIcons name="pencil-outline" size={20} color={tokens.accent.base} />
          </View>
        </View>
      )}
      renderRightActions={() => (
        <View style={styles.swipeHint}>
          <View style={[styles.swipeHintBox, { backgroundColor: hexToRgba(tokens.semantic.negative, 0.14) }]}>
            <MaterialCommunityIcons name="trash-can-outline" size={20} color={tokens.semantic.negative} />
          </View>
        </View>
      )}
    >
      {row}
    </Swipeable>
  );
}

const SOFT_SHADOW = tokens.shadow.subtle;

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  muted: { color: tokens.text.secondary },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: tokens.spacing.lg,
  },
  editBtn: {
    width: 44, height: 44, borderRadius: tokens.radius.pill,
    backgroundColor: hexToRgba(tokens.surface.white, 0.85), borderWidth: 1, borderColor: tokens.surface.glassBorder,
    alignItems: 'center', justifyContent: 'center',
  },

  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  name: { flexShrink: 1, fontSize: tokens.typography.header, lineHeight: 26, fontWeight: '600', color: tokens.text.primary, letterSpacing: -0.48 },
  subtitle: { fontSize: 14, lineHeight: 14, color: tokens.text.tertiary, marginTop: tokens.spacing.chip, letterSpacing: -0.28 },

  pillRow: { flexDirection: 'row', gap: 2, marginTop: 12, marginBottom: tokens.spacing.lg },
  pillRowTight: { marginBottom: 10 },
  pill: { backgroundColor: '#F9FAFF', borderRadius: tokens.radius.pill, paddingHorizontal: tokens.spacing.tight, paddingVertical: 6 },
  pillText: { fontSize: 11, fontWeight: '500', color: hexToRgba(tokens.text.primary, 0.8) },


  softShadow: boxShadow(SOFT_SHADOW),

  // Без своей карточки герою нужен воздух вокруг — иначе он липнет к чипам
  // сверху и к первой карточке снизу.
  heroOpen: { marginBottom: 28 },
  heroTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: tokens.spacing.md },
  // Подпись и сумма — те же размеры, что у «Мой капитал» в аналитике.
  heroLabel: { fontSize: tokens.typography.label, lineHeight: 16, fontWeight: '500', color: tokens.text.tertiary },
  heroAmount: { fontSize: tokens.typography.display, lineHeight: tokens.typography.display + 2, fontWeight: '600', color: tokens.text.primary, letterSpacing: -0.34, marginTop: 6 },
  rateBadge: { alignItems: 'flex-end', backgroundColor: '#F9FAFF', borderRadius: tokens.radius.md, paddingHorizontal: 12, paddingVertical: 10 },
  // На фоне экрана шильдик — полупрозрачно-белый: '#F9FAFF' рассчитан на белую
  // карточку под ним и на градиенте почти пропадает.
  rateBadgeOnBg: { backgroundColor: hexToRgba(tokens.surface.white, 0.4) },
  rateValue: { fontSize: 20, lineHeight: 20, fontWeight: '700', color: tokens.accent.base },
  ratePremiumRow: { flexDirection: 'row', alignItems: 'center', gap: 2, marginTop: 4 },
  rateCaption: { fontSize: 11, lineHeight: 11, color: hexToRgba(tokens.text.primary, 0.4), marginTop: 4 },
  ratePremium: { fontSize: 11, lineHeight: 11, color: hexToRgba(tokens.text.primary, 0.4) },

  lifeWrap: { marginTop: tokens.spacing.lg },
  lifeTrack: { height: 8, borderRadius: 4, overflow: 'hidden' },
  lifeTop: { height: 16, marginBottom: 2 },
  lifeAmount: {
    position: 'absolute', top: 0, textAlign: 'center',
    fontSize: tokens.typography.hint, lineHeight: 15, fontWeight: '600', color: tokens.value.forecast,
  },
  lifeRemain: {
    position: 'absolute', top: 0, right: 0,
    fontSize: tokens.typography.hint, lineHeight: 15, color: tokens.text.tertiary,
  },
  lifeMarks: { height: 14, marginBottom: 3 },
  lifeTriangle: { position: 'absolute', bottom: 0 },
  lifeFinish: { position: 'absolute', right: -2, bottom: -1 },
  lifeSegments: { flexDirection: 'row', gap: SEG_GAP },
  lifeMid: { position: 'absolute', top: 0, textAlign: 'center' },
  lifeFill: { height: 8, borderRadius: 4 },
  lifeLabels: { flexDirection: 'row', alignItems: 'center', marginTop: 8 },
  lifeEdge: { flexShrink: 0, fontSize: tokens.typography.hint, lineHeight: 15, fontWeight: '500', color: tokens.text.secondary },
  lifeEdgeRight: { textAlign: 'right' },
  cpTick: { position: 'absolute', bottom: 0, marginLeft: -1, width: 2, height: 8, borderRadius: 1 },
  lifeInfinity: { fontSize: 18, lineHeight: 18, fontWeight: '500', color: tokens.text.secondary },

  heroGraphWrap: { marginTop: tokens.spacing.xl },

  maturedBanner: {
    borderRadius: tokens.radius.lg,
    padding: tokens.spacing.lg,
    marginBottom: tokens.spacing.lg,
    backgroundColor: hexToRgba(tokens.semantic.warning, 0.1),
  },
  maturedBannerTop: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  maturedBannerTitle: { fontSize: tokens.typography.labelLg, fontWeight: '700', color: tokens.text.primary },
  maturedBannerActions: { flexDirection: 'row', gap: 8, marginTop: tokens.spacing.md },
  maturedActionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: tokens.spacing.chip,
    paddingVertical: tokens.spacing.tight,
    borderRadius: tokens.radius.pill,
    backgroundColor: tokens.surface.white,
  },
  maturedActionText: { fontSize: 13, fontWeight: '600', color: tokens.accent.base },

  finCard: { marginBottom: tokens.spacing.lg, ...boxShadow(SOFT_SHADOW) },
  finTitle: { fontSize: 18, lineHeight: 18, fontWeight: '600', color: tokens.text.primary, letterSpacing: -0.36, marginBottom: tokens.spacing.lg },

  blockHead: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    marginBottom: tokens.spacing.md,
  },
  dayChip: {
    backgroundColor: hexToRgba(tokens.semantic.positive, 0.12),
    borderRadius: tokens.radius.pill,
    paddingHorizontal: tokens.spacing.tight,
    paddingVertical: 5,
  },
  dayChipText: { fontSize: 12, lineHeight: 14, fontWeight: '600', color: tokens.value.earned },
  bigValue: { fontSize: 30, lineHeight: 34, fontWeight: '700', color: tokens.text.primary, letterSpacing: -0.6 },
  // Доход — ниже по весу, чем сумма на счёте в карточке выше (32/600): на 30/700
  // зелёное число перетягивало на себя экран, хотя главное тут — сколько денег.
  incomeValue: { fontSize: 26, lineHeight: 30, fontWeight: '600', color: tokens.text.primary, letterSpacing: -0.5 },
  bigValuePositive: { color: tokens.value.earned },
  bigCaption: { fontSize: tokens.typography.hint, lineHeight: 15, color: tokens.text.tertiary, marginTop: 4 },
  tilesRow: { flexDirection: 'row', gap: tokens.spacing.sm, marginTop: tokens.spacing.lg },
  tile: {
    flex: 1, minWidth: 0,
    backgroundColor: '#F9FAFF',
    borderRadius: tokens.radius.md,
    paddingHorizontal: tokens.spacing.md,
    paddingVertical: tokens.spacing.md,
  },
  tileAccent: { backgroundColor: hexToRgba(tokens.semantic.positive, 0.1) },
  tileLabel: { fontSize: tokens.typography.hint, lineHeight: 14, color: tokens.text.secondary },
  tileValue: { fontSize: 17, lineHeight: 20, fontWeight: '600', color: tokens.value.forecast, marginTop: 6 },
  tileValuePositive: { color: tokens.value.earned },
  tileBrand: { backgroundColor: tokens.accent.soft },
  tileValueBrand: { color: tokens.value.key },
  taxLine: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.sm, marginTop: tokens.spacing.md },
  taxIcon: {
    width: 24, height: 24, borderRadius: 12,
    backgroundColor: hexToRgba(tokens.value.tax, 0.14),
    alignItems: 'center', justifyContent: 'center',
  },
  taxTitle: { fontSize: 13, lineHeight: 16, color: tokens.text.secondary },
  taxWho: { fontSize: 12, lineHeight: 15, color: tokens.text.tertiary, marginTop: 1 },
  taxValue: { fontSize: 16, lineHeight: 20, fontWeight: '700', color: tokens.value.tax },
  taxApprox: { fontWeight: '500', color: tokens.value.forecast },
  // Разбивка дохода по годам — прогноз, поэтому тоном прогноза и без «+».
  yearSplit: { fontSize: 13, lineHeight: 15, color: tokens.value.forecast, marginTop: tokens.spacing.sm, paddingHorizontal: 4 },
  taxExtra: { fontSize: 12, lineHeight: 16, color: tokens.text.tertiary, marginTop: 2 },
  historyCard: { paddingHorizontal: tokens.spacing.lg, paddingBottom: tokens.spacing.sm },
  historyHeader: { paddingTop: tokens.spacing.lg, paddingBottom: tokens.spacing.sm },
  histRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, backgroundColor: tokens.surface.white },
  rowDivider: { borderBottomWidth: 1, borderBottomColor: tokens.surface.hairline },
  histIcon: {
    width: 32, height: 32, borderRadius: 12,
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: tokens.surface.neutral,
  },
  histIconOpen: { backgroundColor: tokens.accent.soft },
  histIconUp: { backgroundColor: hexToRgba(tokens.semantic.positive, 0.12) },
  histIconDown: { backgroundColor: hexToRgba(tokens.semantic.negative, 0.12) },
  histIconCorrection: { backgroundColor: hexToRgba(tokens.category.dfa, 0.14) },
  histDate: { fontSize: 14, fontWeight: '500', color: tokens.text.primary },
  histSub: { fontSize: tokens.typography.hint, color: tokens.text.tertiary, marginTop: 2 },
  histDelta: { fontSize: 14, fontWeight: '700' },
  histDeltaUp: { color: tokens.semantic.positive },
  histDeltaDown: { color: tokens.semantic.negative },
  histBalance: { fontSize: tokens.typography.hint, color: tokens.text.tertiary, marginTop: 2 },

  historyMore: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4,
    paddingVertical: tokens.spacing.md,
  },
  swipeHint: { width: 64, alignItems: 'center', justifyContent: 'center', backgroundColor: tokens.surface.white },
  swipeHintBox: { width: 40, height: 40, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  historyMoreText: { fontSize: 13, fontWeight: '600', color: tokens.accent.base },

  bankCard: boxShadow(SOFT_SHADOW),
  bankRow: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.md },
  bankName: { fontSize: tokens.typography.labelLg, lineHeight: 15, fontWeight: '600', color: tokens.text.primary, letterSpacing: -0.3 },
  bankHint: { fontSize: tokens.typography.hint, lineHeight: 12, color: hexToRgba(tokens.text.primary, 0.3), letterSpacing: -0.24, marginTop: 4 },
  bankOpen: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  bankOpenText: { fontSize: 14, fontWeight: '600', color: tokens.accent.base },
});
