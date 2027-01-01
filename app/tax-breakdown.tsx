import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MaterialIcons } from '@expo/vector-icons';
import { OrgLogo } from '@/components/BankLogo';
import { ScreenBackground } from '@/components/ScreenBackground';
import { Card } from '@/components/Card';
import { SubHeader } from '@/components/SubHeader';
import { SlidingChipTabs } from '@/components/SlidingChipTabs';
import { useData } from '@/state/DataContext';
import { historyYears } from '@/state/history';
import { taxYear } from '@/state/taxYear';
import { taxOverview } from '@/state/taxOverview';
import { addDays, parseLocal } from '@/calc/dayCount';
import { openDatePicker } from '@/lib/datePicker';
import { formatMoney, formatRates } from '@/format';
import { formatDateFull } from '@/format/date';
import { tokens, font, hexToRgba, textRole } from '@/theme';

function Step({ label, value }: { label: string; value: string }) {
  return (
    <View style={st.row}>
      <Text style={st.label}>{label}</Text>
      <Text style={st.amount} numberOfLines={1} adjustsFontSizeToFit>{value}</Text>
    </View>
  );
}

export default function TaxBreakdown() {
  const { data } = useData();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { year: requested } = useLocalSearchParams<{ year?: string }>();
  const today = addDays(new Date(), 0);
  const now = useMemo(() => parseLocal(today), [today]);
  const current = now.getFullYear();
  const years = useMemo(() => [...new Set([current, current - 1, current + 1, 2026, 2027,
    ...historyYears(data, now), ...data.taxYearRecords.map(r => r.year)])].sort((a, b) => b - a), [data, now, current]);
  const [picked, setPicked] = useState<number>();
  const [expanded, setExpanded] = useState(false);
  const [asOf, setAsOf] = useState<string>();
  const year = picked ?? (years.includes(Number(requested)) ? Number(requested) : current);
  const { annual, banks, point, edge, hasUnknownBank } = useMemo(
    () => taxOverview(data, year, now, asOf), [data, year, now, asOf]);
  const { full, agent } = annual;
  const previous = useMemo(() => year === current ? taxYear(data, year - 1, now) : null, [data, year, current, now]);
  const selectYear = (y: number) => {
    setPicked(y);
    setAsOf(undefined);
    setExpanded(false);
  };
  const future = year > current;
  const atEnd = edge === (year + 1) + '-01-01';
  const remain = Math.max(0, full.limit - point.paid);
  const heroDue = year < current || future || remain < 0.005;
  const money = (n: number) => formatMoney(n, { currency: data.settings.defaultCurrency, kopecks: 'hide' });
  const maxDate = year < current ? year + '-12-31' : today;
  const start = year + '-01-01';
  const rates = formatRates(annual.rates);
  const selected = edge > start ? addDays(edge, -1) : start;
  const unchanged = (a: number, b: number) => money(a) === money(b);
  const sameTotals = !future && unchanged(point.paid + point.platform.income, full.paid + full.platform.income) &&
    unchanged(point.withheld + point.platform.tax, full.withheld + full.platform.tax);
  const yearLabel = year < current ? 'Расчёт за ' + year + ' год' : 'Прогноз на конец года';
  return (
    <ScreenBackground>
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{
        paddingTop: tokens.spacing.screenTop, paddingHorizontal: tokens.spacing.screenH, paddingBottom: insets.bottom + 40,
      }}>
        <SubHeader title="Налоги" right={
          <Pressable accessibilityLabel="Настройки налога" hitSlop={10} onPress={() => router.push('/settings/tax')}>
            <MaterialIcons name="tune" size={22} color={tokens.accent.base} />
          </Pressable>
        } />
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <SlidingChipTabs items={years.map(y => ({ key: String(y), label: String(y) }))} value={String(year)}
            onChange={y => selectYear(Number(y))} trackStyle={st.tabs} chipStyle={st.chip}
            pillColor={tokens.accent.light} textStyle={textRole.chip} textColorOff={hexToRgba(tokens.text.primary, 0.5)}
            textColorOn={tokens.text.inverse} />
        </ScrollView>

        <Card style={st.card}>
          <Text style={st.note}>{heroDue ? (year < current ? 'К доплате по расчёту' : 'Прогноз доплаты в ФНС') : 'Остаток общего лимита'}</Text>
          <Text style={[st.hero, heroDue && full.toPay > 0 && { color: tokens.value.tax }]} numberOfLines={1} adjustsFontSizeToFit>
            {money(heroDue ? full.toPay : remain)}
          </Text>
          {!future && (
            <Pressable style={st.row} onPress={() => openDatePicker({ title: 'Выплаты по выбранную дату', value: selected,
              minDate: start, maxDate, onPick: setAsOf })}>
              <Text style={st.link}>{edge === start ? 'На начало года' : 'Выплаты по ' + formatDateFull(selected)}</Text>
              <MaterialIcons name="calendar-today" size={17} color={tokens.accent.base} />
            </Pressable>
          )}
          {!future && <>
            <Step label="Доход до налога" value={money(point.paid + point.platform.income)} />
            <Step label="Удержано · оценка" value={money(point.withheld + point.platform.tax)} />
          </>}
          {!atEnd && !future && <View style={st.sep} />}
          {!atEnd && !sameTotals && <>
            <Text style={st.title}>{yearLabel}</Text>
            <Step label="Доход до налога" value={money(full.paid + full.platform.income)} />
            <Step label="Удержания за год" value={money(full.withheld + full.platform.tax)} />
          </>}
          {!atEnd && sameTotals && <Text style={st.note}>{year < current ? 'До конца года суммы не изменились.' : 'По прогнозу суммы до конца года не изменятся.'}</Text>}
          {!heroDue && <Step label="Прогноз доплаты в ФНС" value={money(full.toPay)} />}
          <Text style={st.note}>Срок уплаты за {year} год — до {formatDateFull(annual.dueDate)}. Сумму и статус платежа проверьте в уведомлении ФНС.</Text>
          <Pressable style={st.row} onPress={() => setExpanded(v => !v)} accessibilityRole="button" accessibilityState={{ expanded }}>
            <Text style={st.link}>Как рассчитан налог за {year} год</Text>
            <MaterialIcons name={expanded ? 'expand-less' : 'expand-more'} size={20} color={tokens.accent.base} />
          </Pressable>
          {expanded && <>
            <Step label="Проценты в расчёте" value={money(full.paid)} />
            <Step label={annual.limitEstimated ? 'Общий лимит · оценка' : 'Общий лимит'} value={money(full.limit)} />
            {!!full.carry && <Step label="Перенос прошлых лет" value={money(full.carry)} />}
            <Step label="Проценты сверх лимита" value={money(full.base)} />
            {full.platform.income > 0 && <>
              <Step label="Доход вне лимита" value={money(full.platform.income)} />
              <Step label="Удержания площадок" value={money(full.platform.tax)} />
            </>}
            <Step label={'НДФЛ · ' + rates} value={money(full.tax + full.platform.tax)} />
          </>}
          {full.withheld > full.tax + 0.01 && <Text style={st.note}>Удержано больше расчётного налога. Возможный возврат уточните в ФНС.</Text>}
        </Card>

        {previous && previous.full.toPay >= 0.5 && previous.dueDate >= today && (
          <Pressable accessibilityRole="button" onPress={() => selectYear(previous.year)}>
            <Card style={st.card}>
              <View style={st.row}>
                <Text style={st.label}>За {previous.year} год до {formatDateFull(previous.dueDate)}</Text>
                <Text style={st.amount}>{money(previous.full.toPay)}</Text>
                <MaterialIcons name="chevron-right" size={18} color={tokens.text.tertiary} />
              </View>
              <Text style={st.note}>Расчётная доплата за прошлый год. Оплата по уведомлению здесь не отслеживается.</Text>
            </Card>
          </Pressable>
        )}

        {agent ? <>
          <Text style={st.section}>Лимиты по банкам</Text>
          <Text style={st.note}>Каждый банк удерживает 13% с процентов сверх {money(full.limit)}{annual.limitEstimated ? ' (предварительный лимит)' : ''}. ФНС применяет один общий лимит и прогрессивную шкалу. Доплата возможна, даже если ни один банк ничего не удержал.</Text>
          {!banks.length && <Card style={st.card}><Text style={st.note}>В {year} году нет банковских выплат, которые расходуют лимит.</Text></Card>}
          {banks.map(b => {
            const crossed = b.crossing && b.crossing < edge;
            const left = future ? Math.max(0, full.limit - b.annualPaid) : b.remaining;
            const percent = full.limit > 0 ? Math.min(100, 100 * left / full.limit) : 0;
            return (
              <Card key={b.org.id} style={st.card}>
                <View style={st.row}>
                  <OrgLogo color={b.org.color} logo={b.org.logo} imageUri={b.org.customImageUri} size={26} radius={8} />
                  <Text style={[st.title, { flex: 1 }]}>{b.org.name}</Text>
                  <Text style={st.amount}>{future ? 'Остаток к концу года · ' + money(left) :
                    left < 0.005 ? 'Лимит исчерпан' : 'Осталось ' + money(left)}</Text>
                </View>
                <View style={st.track}><View style={[st.fill, { width: `${percent}%` }]} /></View>
                {!future && <>
                  <Step label="Проценты до налога" value={money(b.paid)} />
                  {b.held > 0 && <Step label="Удержано · оценка" value={money(b.held)} />}
                </>}
                {!atEnd && !sameTotals && <>
                  {(future || !unchanged(b.annualPaid, b.paid)) && <Step label={year < current ? 'Проценты за год' : 'Прогноз процентов'} value={money(b.annualPaid)} />}
                  {b.annualHeld > 0 && (future || !unchanged(b.annualHeld, b.held)) && <Step label={year < current ? 'Удержано за год' : 'Прогноз удержаний за год'} value={money(b.annualHeld)} />}
                </>}
                <Text style={st.note}>{b.crossing
                  ? (crossed || year < current ? 'Превышение лимита · ' : 'Прогноз превышения · ') + formatDateFull(b.crossing)
                  : year < current ? 'За год лимит не превышен' : 'До конца года превышение не прогнозируется'}</Text>
              </Card>
            );
          })}
          <Text style={st.foot}>Для лимита берётся максимальная ключевая ставка на первое число каждого месяца за {year - 1} год × 1 млн ₽. Вклады и счета объединены по площадке. Разные записи одного банка автоматически не объединяются.</Text>
          {hasUnknownBank && <Text style={st.foot}>Часть вкладов оформлена через площадки без привязки к банку. Они входят в общий расчёт, но банк для них не определён.</Text>}
        </> : <Text style={st.foot}>За {year} год действует общий лимит. Банки ещё не удерживают НДФЛ с процентов. Налоговая рассчитывает его по итогам года.</Text>}
        <Text style={st.foot}>Учтены выплаты, входящие в расчёт налога. Если удержание не подтверждено, показана оценка. Прогноз учитывает текущие договоры, ставки и записанные операции.</Text>
        {full.platform.income > 0 && <Text style={st.foot}>Купоны и ЦФА не расходуют лимит. Удержание площадки оценочное. Не включайте эти суммы повторно в прочий доход.</Text>}
        {data.assets.some(a => a.currency !== 'RUB') && <Text style={st.foot}>Для валютных выплат оценка приблизительная. Сверьте курс ЦБ на дату выплаты.</Text>}
        {agent && <Text style={st.foot}>Перенос лимита рассчитан для одного длинного вклада без других вкладов в прошлые годы.</Text>}
      </ScrollView>
    </ScreenBackground>
  );
}

const st = StyleSheet.create({
  tabs: { alignSelf: 'flex-start', gap: 2, padding: 1, borderRadius: tokens.radius.pill, backgroundColor: tokens.surface.tabOff },
  chip: { alignItems: 'center', justifyContent: 'center', height: 25, paddingHorizontal: tokens.spacing.tight, borderRadius: tokens.radius.pill },
  card: { marginTop: tokens.spacing.md },
  hero: { ...textRole.heroValueSm, color: tokens.text.primary, letterSpacing: -0.6, marginTop: 2 },
  section: { ...textRole.sectionTitle, marginTop: tokens.spacing.xl, marginBottom: tokens.spacing.sm },
  title: { ...textRole.rowTitle, fontFamily: font.semibold },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: tokens.spacing.sm, paddingVertical: 5 },
  label: { ...textRole.rowTitle, fontFamily: font.regular, color: tokens.text.secondary, flex: 1 },
  amount: { ...textRole.rowTitle, flexShrink: 1, maxWidth: '55%' },
  note: { fontSize: 13, lineHeight: 15, color: tokens.text.secondary },
  foot: { ...textRole.rowSubtitle, lineHeight: 17, marginTop: tokens.spacing.md },
  link: { ...textRole.rowSubtitle, color: tokens.accent.base },
  sep: { height: 1, backgroundColor: tokens.surface.hairline, marginVertical: tokens.spacing.md },
  track: { height: 8, borderRadius: 4, backgroundColor: hexToRgba(tokens.value.tax, 0.12), overflow: 'hidden', marginVertical: tokens.spacing.sm },
  fill: { height: 8, borderRadius: 4, backgroundColor: tokens.value.tax },
});
