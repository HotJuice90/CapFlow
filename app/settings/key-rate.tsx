import React, { useMemo, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import Svg, { Defs, LinearGradient, RadialGradient, Stop, Text as SvgText, Circle, Path } from 'react-native-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MaterialIcons } from '@expo/vector-icons';
import { ScreenBackground } from '@/components/ScreenBackground';
import { SpinIcon } from '@/components/SpinIcon';
import { RefreshIcon } from '@/components/RefreshIcon';
import { boxShadow } from '@/theme/shadow';
import { useData } from '@/state/DataContext';
import { latestDisplayedMeeting, upcomingMeetings } from '@/domain/keyRateMeetings';
import { appAlert } from '@/lib/dialog';
import { tokens, font, hexToRgba } from '@/theme';
import { formatDateFull, plural } from '@/format/date';
import { tapBuzz, successBuzz, warnBuzz } from '@/lib/haptics';

// Цвета трендов — 1в1 из Figma (не токены приложения: это конкретно палитра
// «ключевой ставки», зелёный/красный там ярче и холоднее бренд-акцента).
const TREND_DOWN = '#18C186';
const TREND_UP = '#C11848';
const TREND_FLAT = '#6693A9';

// Календарная дата ЦБ задана по Москве, без преобразования в часовой пояс устройства.
const meetingDateLabel = (iso: string) => iso.split('-').reverse().join('.');

function formatRate(v: number): string {
  return Number.isInteger(v) ? String(v) : String(v).replace('.', ',');
}

function formatDelta(v: number): string {
  const sign = v > 0 ? '+' : v < 0 ? '−' : '';
  const abs = Math.abs(v);
  // Шильдик всегда с одним знаком после запятой (N,N): −0,5, +2,0.
  // Исключение — четвертьпунктовый шаг ЦБ (−0,25): его показываем с двумя.
  const decimals = Math.round(abs * 100) % 10 === 0 ? 1 : 2;
  return `${sign}${abs.toFixed(decimals).replace('.', ',')}`;
}

/** Иконки трендов в строке — зигзаг из Figma. В оригинале стоит transform:
 * scaleY(-1) (класс -scale-y-100) — без него зигзаг рисуется вверх ногами. */
function TrendIcon({ dir, size = 24 }: { dir: number; size?: number }) {
  const d =
    dir < 0
      ? 'M18.5858 8H15V6H20.5C21.3284 6 22 6.67157 22 7.5V13H20V9.41421L13.7071 15.7071C13.3166 16.0976 12.6834 16.0976 12.2929 15.7071L9 12.4142L3.70711 17.7071L2.29289 16.2929L8.29289 10.2929C8.68342 9.90237 9.31658 9.90237 9.70711 10.2929L13 13.5858L18.5858 8Z'
      : dir > 0
        ? 'M18.5858 16H15V18H20.5C21.3284 18 22 17.3284 22 16.5V11H20V14.5858L14.7071 9.29289C14.3166 8.90237 13.6834 8.90237 13.2929 9.29289L10 12.5858L3.70711 6.29289L2.29289 7.70711L9.29289 14.7071C9.68342 15.0976 10.3166 15.0976 10.7071 14.7071L14 11.4142L18.5858 16Z'
        : 'M2.91399 13L2.91399 11H18.0856L15.7927 8.70711L17.2069 7.29289L20.4998 10.5858C21.2808 11.3668 21.2808 12.6332 20.4998 13.4142L17.2069 16.7071L15.7927 15.2929L18.0856 13H2.91399Z';
  const color = dir < 0 ? TREND_DOWN : dir > 0 ? TREND_UP : TREND_FLAT;
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" style={{ transform: [{ scaleY: -1 }] }}>
      <Path d={d} fill={color} />
    </Svg>
  );
}

// Скруглённый треугольник для рекорд-маркера (макс/мин за всю историю) —
// точный путь из Figma, viewBox 12×12. Вниз — тот же путь, повёрнутый на 180°.
const TRIANGLE_PATH =
  'M9.59961 8.5168C9.59961 8.22721 9.53561 7.94968 9.42192 7.74623L6.74828 2.96175C6.33478 2.21223 5.66437 2.21223 5.25088 2.96175L2.57729 7.74623C2.4636 7.94968 2.39961 8.2272 2.39961 8.51679C2.39961 9.11482 2.66706 9.59961 2.99698 9.59961L9.00224 9.59961C9.33216 9.59961 9.59961 9.11482 9.59961 8.5168Z';

/** Маленький треугольник — рекордный максимум/минимум за всю историю. */
function RecordMark({ kind }: { kind: 'max' | 'min' }) {
  const color = kind === 'max' ? TREND_UP : TREND_DOWN;
  return (
    <Svg width={9} height={9} viewBox="0 0 12 12" style={[styles.recordMark, kind === 'min' && { transform: [{ rotate: '180deg' }] }]}>
      <Path d={TRIANGLE_PATH} fill={color} />
    </Svg>
  );
}

interface HistoryRowData {
  date: string;
  rate: number;
  delta?: number;
  isMax: boolean;
  isMin: boolean;
}

const HistoryRow = React.memo(function HistoryRow({ row }: { row: HistoryRowData }) {
  const dir = row.delta === undefined ? 0 : Math.sign(row.delta);
  // Для ключевой ставки принято обратное биржевому: снижение — «хорошо» (зелёное),
  // повышение — «плохо» (красное) — так подаёт сам ЦБ и финансовые СМИ.
  return (
    <View style={styles.row}>
      <View style={styles.rowLeft}>
        <View style={[styles.iconBox, iconTint(dir)]}>
          <TrendIcon dir={dir} size={22} />
        </View>
        <Text style={styles.rowDate}>{formatDateFull(row.date)}</Text>
      </View>
      <View style={styles.rowRight}>
        <View style={styles.rateRow}>
          <Text style={styles.rowRate}>{formatRate(row.rate)}%</Text>
          {row.isMax ? <RecordMark kind="max" /> : row.isMin ? <RecordMark kind="min" /> : null}
        </View>
        {row.delta !== undefined ? (
          <View style={styles.deltaPill}>
            <Text style={styles.deltaText}>{formatDelta(row.delta)}</Text>
          </View>
        ) : null}
      </View>
    </View>
  );
});

export default function KeyRateScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { data, refreshKeyRate } = useData();
  const [loading, setLoading] = useState(false);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const now = new Date();
  const meetings = upcomingMeetings(now, data.meetingCalendar?.dates);
  const last = latestDisplayedMeeting(now, data.meetingCalendar?.dates);

  // Сохранённая история (см. AppData.keyRateHistory) — не гоняем весь список
  // с сети каждый раз, только домердживаем свежее по кнопке.
  const history = data.keyRateHistory;
  const latest = history[0];
  const oldestYear = new Date(history[history.length - 1].date).getFullYear();

  // Считаем один раз на изменение истории (она статична между обновлениями),
  // а не заново на каждый ререндер экрана — раньше пересчитывалось и на простое
  // открытие «Обновить», и список из 65 SVG-плашек рендерился весь целиком.
  const rows = useMemo<HistoryRowData[]>(() => {
    const rates = history.map((p) => p.rate);
    const maxRate = Math.max(...rates);
    const minRate = Math.min(...rates);
    return history.map((point, i) => {
      const prev = history[i + 1];
      const delta = prev ? point.rate - prev.rate : undefined;
      return { date: point.date, rate: point.rate, delta, isMax: point.rate === maxRate, isMin: point.rate === minRate };
    });
  }, [history]);

  // Ширина SVG под цифры — впритык к их числу символов (эмпирически ~44px/символ
  // при fontSize 76 и letterSpacing -2), чтобы «%» рядом не гулял по экрану.
  const rateStr = formatRate(latest.rate);
  const numberW = rateStr.length * 44;

  const onRefresh = async () => {
    tapBuzz();
    setLoading(true);
    try {
      await refreshKeyRate();
      successBuzz();
    } catch {
      warnBuzz();
      appAlert('Не удалось обновить', 'Нет связи с сайтом ЦБ. Проверьте интернет и повторите попытку. Пока показаны последние сохранённые данные.');
    } finally {
      setLoading(false);
    }
  };

  const ListHeader = (
    <>
      <View style={styles.header}>
        <View style={styles.headerLeft}>
          <Pressable onPress={() => router.back()} hitSlop={12} style={styles.backBtn}>
            <MaterialIcons name="arrow-back-ios-new" size={20} color={tokens.text.primary} />
          </Pressable>
          <Text style={styles.headerTitle}>Ключевая ставка ЦБ</Text>
        </View>
        <Pressable onPress={onRefresh} hitSlop={12} style={styles.refreshBtn} disabled={loading}>
          <SpinIcon spinning={loading}>
            <RefreshIcon size={18} color={tokens.accent.base} />
          </SpinIcon>
        </Pressable>
      </View>

      {/* Крупная ставка градиентом по центру — мягкое размытое свечение позади,
          «%» приподнят и бледный, почти вплотную к верху цифр (как в макете). */}
      <View style={styles.hero}>
        <Svg width={600} height={600} style={styles.glow} pointerEvents="none">
          <Defs>
            <RadialGradient id="glow" cx="50%" cy="50%" r="50%">
              <Stop offset="0" stopColor="#ECD0FF" stopOpacity={0.16} />
              <Stop offset="0.2" stopColor="#ECD0FF" stopOpacity={0.13} />
              <Stop offset="0.4" stopColor="#ECD0FF" stopOpacity={0.09} />
              <Stop offset="0.6" stopColor="#ECD0FF" stopOpacity={0.05} />
              <Stop offset="0.8" stopColor="#ECD0FF" stopOpacity={0.02} />
              <Stop offset="1" stopColor="#ECD0FF" stopOpacity={0} />
            </RadialGradient>
          </Defs>
          <Circle cx="300" cy="300" r="300" fill="url(#glow)" />
        </Svg>

        <View style={styles.valueRow}>
          <Svg width={numberW} height={84}>
            <Defs>
              <LinearGradient id="rateGrad" x1="0" y1="0" x2="1" y2="1">
                <Stop offset="0" stopColor={tokens.accent.light} />
                <Stop offset="1" stopColor={tokens.accent.base} />
              </LinearGradient>
            </Defs>
            <SvgText
              x="100%"
              y="66"
              textAnchor="end"
              fontSize="76"
              fontFamily={font.semibold}
              letterSpacing="-2"
              fill="url(#rateGrad)"
            >
              {rateStr}
            </SvgText>
          </Svg>
          <Text style={styles.percent}>%</Text>
        </View>
        {last && <Text style={styles.latestMeeting}>Последнее заседание {meetingDateLabel(last)}</Text>}
      </View>

      <View style={styles.meetingCard}>
        <Pressable
          style={styles.meetingHeader}
          accessibilityRole="button"
          accessibilityState={{ expanded: calendarOpen }}
          onPress={() => { tapBuzz(); setCalendarOpen(open => !open); }}
        >
          <View style={[styles.iconBox, styles.iconFlat, { height: 49, alignSelf: 'center' }]}>
            <MaterialIcons name="event" size={22} color={tokens.accent.base} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={styles.rowDate}>Ближайшее заседание ЦБ</Text>
            <Text style={styles.meetingDate}>{meetings[0] ? meetingDateLabel(meetings[0]) : 'Нет данных'}</Text>
          </View>
          <MaterialIcons name={calendarOpen ? 'expand-less' : 'expand-more'} size={24} color={tokens.text.secondary} />
        </Pressable>
        {calendarOpen && (
          <View style={styles.meetingList}>
            <Text style={styles.rowDate}>Календарь заседаний</Text>
            {meetings.map(date => (
              <View style={styles.meetingListRow} key={date}>
                <Text style={styles.meetingListDate}>{meetingDateLabel(date)}</Text>
                {date === meetings[0] && <Text style={styles.cardSubtitle}>Ближайшее</Text>}
              </View>
            ))}
            {!meetings.length && <Text style={styles.cardSubtitle}>Обновите данные, чтобы проверить расписание.</Text>}
            <Text style={styles.cardSubtitle}>{data.meetingCalendar ? 'Сверено с ЦБ: ' + formatDateFull(data.meetingCalendar.checkedAt) : 'Встроенное расписание ЦБ'}</Text>
          </View>
        )}
      </View>

      {/* «Динамика» — без общего белого бенто: заголовок и плашки лежат прямо
          на фоне экрана, у каждой плашки своя полупрозрачная заливка. */}
      <View style={styles.cardHeader}>
        <Text style={styles.cardTitle}>Динамика</Text>
        <Text style={styles.cardSubtitle}>{history.length} {plural(history.length, ['изменение', 'изменения', 'изменений'])} с {oldestYear}</Text>
      </View>
    </>
  );

  return (
    <ScreenBackground>
      <FlatList
        data={rows}
        keyExtractor={(row) => row.date}
        renderItem={({ item }) => <HistoryRow row={item} />}
        ItemSeparatorComponent={() => <View style={{ height: 4 }} />}
        ListHeaderComponent={ListHeader}
        contentContainerStyle={{ paddingTop: tokens.spacing.screenTop, paddingHorizontal: tokens.spacing.screenH, paddingBottom: insets.bottom + tokens.spacing.xl }}
        showsVerticalScrollIndicator={false}
        // История редко превышает пару экранов — держим окно шире дефолта,
        // чтобы скролл не «мигал» пустыми плашками при быстрой прокрутке.
        windowSize={7}
      />
    </ScreenBackground>
  );
}

function iconTint(dir: number) {
  if (dir < 0) return styles.iconDown;
  if (dir > 0) return styles.iconUp;
  return styles.iconFlat;
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: tokens.spacing.xl,
  },
  headerLeft: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.md, flex: 1 },
  backBtn: { width: 24 },
  headerTitle: { flex: 1, fontFamily: font.semibold, fontSize: tokens.typography.header, color: tokens.text.primary, letterSpacing: -0.24 },
  refreshBtn: {
    width: 44,
    height: 44,
    borderRadius: 30,
    backgroundColor: hexToRgba(tokens.surface.white, 0.5),
    borderWidth: 1,
    borderColor: hexToRgba(tokens.surface.white, 0.5),
    alignItems: 'center',
    justifyContent: 'center',
  },

  hero: { alignItems: 'center', justifyContent: 'center', paddingVertical: tokens.spacing.xl },
  glow: { position: 'absolute', top: 60 },
  latestMeeting: { fontFamily: font.regular, color: tokens.text.secondary, fontSize: tokens.typography.body, marginTop: tokens.spacing.sm },
  valueRow: { flexDirection: 'row', alignItems: 'flex-start' },
  percent: {
    fontFamily: font.semibold,
    fontSize: 30,
    lineHeight: 34,
    color: 'rgba(0,0,0,0.2)',
    marginTop: 4,
    marginLeft: 2,
  },

  meetingCard: {
    borderRadius: 20,
    marginBottom: tokens.spacing.xl,
    backgroundColor: tokens.surface.rowTint,
    padding: tokens.spacing.tight,
    ...boxShadow(tokens.shadow.subtle),
  },
  meetingHeader: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.tight },
  meetingDate: { fontFamily: font.semibold, fontSize: 18, color: tokens.text.primary, marginTop: 4 },
  meetingList: { gap: tokens.spacing.tight, marginTop: tokens.spacing.md, paddingHorizontal: tokens.spacing.tight, paddingBottom: tokens.spacing.tight },
  meetingListRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  meetingListDate: { fontFamily: font.medium, fontSize: 15, color: tokens.text.primary },

  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: tokens.spacing.tight,
    marginBottom: tokens.spacing.md,
  },
  cardTitle: { fontFamily: font.semibold, fontSize: 20, color: tokens.text.primary, letterSpacing: -0.2 },
  cardSubtitle: { fontFamily: font.regular, fontSize: tokens.typography.hint, color: hexToRgba(tokens.text.primary, 0.3), letterSpacing: -0.24 },

  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    height: 69,
    borderRadius: 20,
    paddingLeft: 8,
    paddingRight: 12,
    paddingVertical: tokens.spacing.tight,
    backgroundColor: tokens.surface.rowTint,
    ...boxShadow(tokens.shadow.subtle),
  },

  rowLeft: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.tight, alignSelf: 'stretch' },
  iconBox: { width: 49, aspectRatio: 1, borderRadius: 18, alignItems: 'center', justifyContent: 'center', alignSelf: 'stretch' },
  iconUp: { backgroundColor: hexToRgba(TREND_UP, 0.05) },
  iconDown: { backgroundColor: hexToRgba(TREND_DOWN, 0.05) },
  iconFlat: { backgroundColor: hexToRgba(TREND_FLAT, 0.05) },
  rowDate: { fontFamily: font.medium, fontSize: 16, color: tokens.text.secondary },

  rowRight: { alignItems: 'flex-end', gap: 4 },
  rateRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 3 },
  rowRate: { fontFamily: font.semibold, fontSize: 18, lineHeight: 18, color: tokens.text.primary },
  recordMark: { marginTop: 1 },
  deltaPill: { backgroundColor: '#f9faff', borderRadius: tokens.radius.pill, paddingHorizontal: 8, paddingVertical: 6 },
  deltaText: { fontFamily: font.medium, fontSize: 11, lineHeight: 11, color: hexToRgba(tokens.text.primary, 0.8) },
});
