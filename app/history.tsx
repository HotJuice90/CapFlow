import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View, type ViewStyle } from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MaterialIcons } from '@expo/vector-icons';
import { ScreenBackground } from '@/components/ScreenBackground';
import { Card } from '@/components/Card';
import { InfoTap } from '@/components/InfoTap';
import { MonthlyIncomeChart } from '@/components/MonthlyIncomeChart';
import { SlidingChipTabs } from '@/components/SlidingChipTabs';
import { TaxLine } from '@/components/TaxLine';
import { HistoryRowCard } from '@/components/history/HistoryRowCard';
import { useData } from '@/state/DataContext';
import { defaultHistoryYear, historyYear, historyYears, isDuePending, type HistoryYear } from '@/state/history';
import type { CurrencyCode } from '@/domain/types';
import { tokens, font, hexToRgba, textRole } from '@/theme';
import { formatMoney, formatPercent } from '@/format';
import { addDays } from '@/calc/dayCount';
import { tapBuzz } from '@/lib/haptics';

/** Больше не помещается в ширину экрана — ряд годов прокручивается. */
const YEARS_IN_ROW = 5;

/**
 * «Сколько я заработал за год»: итог, график по месяцам и вклад каждого
 * инструмента, включая закрытые. Все числа — state/history.ts.
 */
export default function HistoryScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { data, loading } = useData();
  const cur = data.settings.defaultCurrency;

  const years = useMemo(() => historyYears(data), [data]);
  const initialYear = useMemo(() => defaultHistoryYear(data), [data]);
  const [picked, setPicked] = useState<number | null>(null);
  // Выбранный год мог исчезнуть вместе с активом.
  const year = picked !== null && years.includes(picked) ? picked : initialYear;
  const history = useMemo(() => historyYear(data, year), [data, year]);
  const today = addDays(new Date(), 0);

  const chips = (
    <SlidingChipTabs
      items={years.map((y) => ({ key: String(y), label: String(y) }))}
      value={String(year)}
      onChange={(y) => setPicked(Number(y))}
      trackStyle={styles.yearTrack}
      chipStyle={styles.yearChip}
      pillColor={tokens.accent.light}
      textStyle={styles.yearText}
      textColorOff={hexToRgba(tokens.text.primary, 0.5)}
      textColorOn={tokens.text.inverse}
    />
  );

  return (
    <ScreenBackground>
      <ScrollView
        contentContainerStyle={{
          paddingTop: tokens.spacing.screenTop,
          paddingHorizontal: tokens.spacing.screenH,
          paddingBottom: insets.bottom + 40,
        }}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.header}>
          <Pressable onPress={() => router.back()} hitSlop={12} style={styles.backBtn}>
            <MaterialIcons name="arrow-back-ios-new" size={20} color={tokens.text.primary} />
          </Pressable>
          <Text style={styles.headerTitle}>История</Text>
        </View>

        {loading ? null : years.length === 0 ? (
          <Card style={styles.empty}>
            <View style={styles.emptyBody}>
              <MaterialIcons name="history" size={40} color={tokens.accent.base} />
              <Text style={styles.emptyTitle}>Истории пока нет</Text>
              <Text style={styles.emptyHint}>{'Добавьте актив,\nи здесь появится доход по годам'}</Text>
              <Pressable style={styles.emptyBtn} onPress={() => { tapBuzz(); router.push('/asset/form'); }}>
                <Text style={styles.emptyBtnText}>Добавить актив</Text>
              </Pressable>
            </View>
          </Card>
        ) : (
          <>
            {years.length > YEARS_IN_ROW ? (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.yearScroll} contentContainerStyle={styles.yearScrollInner}>
                {chips}
              </ScrollView>
            ) : years.length > 1 ? chips : null}

            <YearSummary history={history} currency={cur} style={years.length > 1 ? styles.belowChips : undefined} />

            {isDuePending(history) ? (
              <Card style={styles.due}>
                <Pressable
                  style={({ pressed }) => [styles.dueRow, pressed && styles.pressed]}
                  onPress={() => { tapBuzz(); router.push(`/tax-breakdown?year=${year}` as never); }}
                >
                  <TaxLine
                    title={`${history.current ? '~ ' : ''}Доплатить до 1 декабря ${year + 1}`}
                    amount={formatMoney(history.toPay, { currency: cur, kopecks: 'hide' })}
                    who={history.current ? 'если считать на сегодня' : 'ФНС пришлёт уведомление'}
                  />
                </Pressable>
              </Card>
            ) : null}

            {history.rows.length === 0 ? (
              <Card style={styles.noIncome}>
                <Text style={styles.noIncomeText}>В этом году дохода не было</Text>
              </Card>
            ) : (
              <>
                <Text style={styles.section}>По месяцам</Text>
                <MonthlyIncomeChart key={year} data={history.months} currency={cur} />

                <View style={styles.sectionRow}>
                  <Text style={styles.sectionInline}>Инструменты</Text>
                  {history.rows.length > 1 ? <Text style={styles.sectionCount}>{history.rows.length}</Text> : null}
                </View>
                <View style={styles.list}>
                  {history.rows.map((row) => (
                    <HistoryRowCard
                      key={row.asset.id}
                      row={row}
                      currency={cur}
                      ongoing={history.current && !row.closedInYear && row.to === today}
                    />
                  ))}
                </View>
              </>
            )}
          </>
        )}
      </ScrollView>
    </ScreenBackground>
  );
}

/** Итог года: чистыми крупно, под чертой — из чего он сложился. */
function YearSummary({ history, currency, style }: { history: HistoryYear; currency: CurrencyCode; style?: ViewStyle }) {
  const router = useRouter();
  const { year, current, earned, tax, net, avgRate, netRate, forecast } = history;
  const money = (v: number) => formatMoney(v, { currency, kopecks: 'hide' });
  const signed = (v: number) => `${v >= 0.5 ? '+' : ''}${money(v)}`;
  const tone = (v: number) => ({ color: v <= -0.5 ? tokens.value.outflow : tokens.value.earned });

  return (
    <Card style={style}>
      <Text style={textRole.blockLabel}>
        {current ? 'Заработано чистыми с 1 января' : `Заработано чистыми за ${year} год`}
      </Text>
      <Text style={[styles.net, tone(net)]} numberOfLines={1} adjustsFontSizeToFit>{signed(net)}</Text>
      {/* Прогноз, равный факту, ничего не добавляет: 31 декабря или всё закрыто. */}
      {forecast && Math.abs(forecast.net - net) >= 1 ? (
        <Text style={styles.forecast} numberOfLines={1}>~ к концу года {signed(forecast.net)}</Text>
      ) : null}
      <View style={styles.sep} />
      <View style={styles.stats}>
        <View style={styles.stat}>
          <Stat label="Заработано" value={signed(earned)} color={tone(earned).color} />
        </View>
        <Pressable
          style={({ pressed }) => [styles.stat, pressed && styles.pressed]}
          onPress={() => { tapBuzz(); router.push(`/tax-breakdown?year=${year}` as never); }}
        >
          <Stat label="Налог" value={money(tax)} color={tokens.value.tax} />
        </Pressable>
        <View style={styles.stat}>
          <InfoTap
            title="Средняя ставка"
            message={`Доход года на каждый вложенный рубль с учётом пополнений и снятий. После налога — ${formatPercent(netRate)}`}
          >
            <Stat label="Средняя ставка" value={formatPercent(avgRate)} color={tokens.text.primary} />
          </InfoTap>
        </View>
      </View>
    </Card>
  );
}

function Stat({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <View>
      <Text style={textRole.rowSubtitle} numberOfLines={1}>{label}</Text>
      <Text style={[styles.statValue, { color }]} numberOfLines={1} adjustsFontSizeToFit>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.md, marginBottom: tokens.spacing.xl },
  backBtn: { width: 24 },
  headerTitle: { flex: 1, ...textRole.subHeaderTitle },
  pressed: { opacity: 0.6 },

  // Как переключатель периода в аналитике, но на фоне экрана: трек заметнее.
  yearScroll: { marginHorizontal: -tokens.spacing.screenH },
  yearScrollInner: { paddingHorizontal: tokens.spacing.screenH },
  yearTrack: {
    alignSelf: 'flex-start', gap: 2, padding: 1,
    borderRadius: tokens.radius.pill, backgroundColor: tokens.surface.tabOff,
  },
  yearChip: { alignItems: 'center', justifyContent: 'center', height: 25, paddingHorizontal: tokens.spacing.tight, borderRadius: tokens.radius.pill },
  yearText: textRole.chip,

  belowChips: { marginTop: tokens.spacing.lg },
  net: { ...textRole.heroValueSm, marginTop: tokens.spacing.chip },
  forecast: { ...textRole.rowSubtitle, color: tokens.value.forecast, marginTop: tokens.spacing.xs },
  sep: { height: 1, backgroundColor: tokens.surface.hairline, marginVertical: tokens.spacing.lg },
  stats: { flexDirection: 'row', gap: tokens.spacing.md },
  stat: { flex: 1, minWidth: 0 },
  statValue: { ...textRole.statValue, marginTop: tokens.spacing.xs },

  due: { marginTop: tokens.spacing.xs },
  // У строки налога свой отступ сверху — рассчитан на место внутри карточки актива.
  dueRow: { marginTop: -tokens.spacing.md },

  section: { ...textRole.sectionTitle, marginTop: 40, marginBottom: 14, paddingLeft: 8 },
  sectionRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8, marginTop: 40, marginBottom: 14, paddingLeft: 8 },
  sectionInline: textRole.sectionTitle,
  sectionCount: { ...textRole.chip, color: tokens.text.tertiary },
  list: { gap: 4 },

  noIncome: { marginTop: tokens.spacing.xs },
  noIncomeText: { ...textRole.rowTitle, color: tokens.text.secondary, textAlign: 'center' },

  empty: { marginTop: tokens.spacing.sm },
  emptyBody: { alignItems: 'center', paddingVertical: tokens.spacing.lg },
  emptyTitle: { ...textRole.sectionTitle, marginTop: tokens.spacing.md },
  emptyHint: { ...textRole.rowTitle, lineHeight: 20, color: tokens.text.secondary, textAlign: 'center', marginTop: tokens.spacing.sm },
  emptyBtn: {
    marginTop: tokens.spacing.lg, backgroundColor: tokens.accent.base,
    paddingHorizontal: tokens.spacing.xl, paddingVertical: tokens.spacing.md, borderRadius: tokens.radius.pill,
  },
  emptyBtnText: { ...textRole.rowTitle, fontFamily: font.semibold, color: tokens.text.inverse },
});
