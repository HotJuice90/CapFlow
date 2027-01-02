import React, { useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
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
import { formatDateFull, formatDateShort, formatDateTiny, formatMonthYear } from '@/format/date';
import { tokens, font, hexToRgba, textRole } from '@/theme';

function BalanceBar({ left, limit }: { left: number; limit: number }) {
  const percent = limit > 0 ? Math.min(100, 100 * left / limit) : 0;
  return <View style={st.track}>
    {percent > 0 && <LinearGradient colors={[hexToRgba(tokens.value.tax, 0.55), tokens.value.tax]}
      start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} style={[st.fill, { width: `${percent}%` }]} />}
  </View>;
}

function Step({ label, value }: { label: string; value: string }) {
  return (
    <View style={st.line}>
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
    ...historyYears(data, now), ...data.taxYearRecords.map(r => r.year)])].sort((a, b) => a - b), [data, now, current]);
  const [picked, setPicked] = useState<number>();
  const [expanded, setExpanded] = useState(false);
  const [asOf, setAsOf] = useState<string>();
  const tabs = useRef<ScrollView>(null);
  const year = picked ?? (years.includes(Number(requested)) ? Number(requested) : current);
  const { annual, banks, point, edge, hasUnknownBank, position, limitDate, transition } = useMemo(
    () => taxOverview(data, year, now, asOf), [data, year, now, asOf]);
  const { full, agent } = annual;
  const previous = useMemo(() => year === current ? taxYear(data, year - 1, now) : null, [data, year, current, now]);
  const [bankOpen, setBankOpen] = useState<string>();
  const [bankHelp, setBankHelp] = useState(false);
  const [help, setHelp] = useState(false);
  const selectYear = (y: number) => {
    if (year === y) return;
    setPicked(y);
    setAsOf(undefined);
    setExpanded(false);
    setBankHelp(false);
    setBankOpen(undefined);
    setHelp(false);
  };
  const future = year > current;
  const past = year < current;
  const atEnd = edge === (year + 1) + '-01-01';
  const display = future ? full : point;
  const remain = Math.max(0, full.limit - display.paid);
  const excess = Math.max(0, display.paid - full.limit);
  const limitTitle = excess >= 0.005 ? 'Сверх лимита' : 'Осталось без налога';
  const money = (n: number) => formatMoney(n, { currency: data.settings.defaultCurrency, kopecks: 'hide' });
  const rub = (n: number) => formatMoney(n, { currency: 'RUB', kopecks: 'hide', abbreviateMillions: false });
  const maxDate = past ? year + '-12-31' : today;
  const start = year + '-01-01';
  const selected = edge > start ? addDays(edge, -1) : start;
  const dateLabel = edge === start ? 'Начало года' : 'По ' + formatDateShort(parseLocal(selected));
  const yearTitle = past ? 'Итог за ' + year + ' год' : 'Прогноз на ' + year + ' год';
  const held = full.withheld + full.platform.tax;
  const hasSlice = !atEnd && !future;
  const stepLabel = transition && formatMonthYear(year, Number(transition.slice(5, 7)) - 1).split(' ')[0];
  const settings = () => router.push('/settings/tax');
  const hasFX = data.assets.some(a => a.currency !== 'RUB');
  const info = (label: string, open: boolean, toggle: () => void) => (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded: open }}
      hitSlop={10} onPress={toggle}>
      <MaterialIcons name={open ? 'expand-less' : 'info-outline'} size={20} color={tokens.accent.base} />
    </Pressable>
  );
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
        <ScrollView horizontal ref={tabs} showsHorizontalScrollIndicator={false}
          contentContainerStyle={st.tabContent}
          onContentSizeChange={width => tabs.current?.scrollTo({
            x: Math.max(0, years.indexOf(year) - 1) * width / years.length, animated: false,
          })}>
          <SlidingChipTabs items={years.map(y => ({ key: String(y), label: String(y) }))} value={String(year)}
            onChange={y => selectYear(Number(y))} trackStyle={st.tabs} chipStyle={st.chip}
            pillColor={tokens.accent.light} textStyle={st.yearText} activeFontFamily={font.semibold} textColorOff={hexToRgba(tokens.text.primary, 0.5)}
            textColorOn={tokens.text.inverse} />
        </ScrollView>

        <Card style={st.card}>
          <View style={st.line}>
            <Text style={st.caption}>{future ? '~ ' : ''}{limitTitle}</Text>
            {!future && (
              <Pressable style={st.date} accessibilityRole="button" hitSlop={8} onPress={() => openDatePicker({
                title: 'Выплаты по выбранную дату', value: selected, minDate: start, maxDate, onPick: setAsOf,
              })}>
                <Text style={st.link}>{dateLabel}</Text>
                <MaterialIcons name="calendar-today" size={16} color={tokens.accent.base} />
              </Pressable>
            )}
          </View>
          <Text style={[st.hero, excess >= 0.005 && st.accent]} numberOfLines={1} adjustsFontSizeToFit>{money(excess >= 0.005 ? excess : remain)}</Text>
          <Text style={st.note}>{limitDate
            ? (limitDate < edge ? 'Лимит исчерпан ' : '~ Лимит закончится ') + formatDateShort(parseLocal(limitDate))
            : past ? 'Лимит не исчерпан' : 'По прогнозу хватит до конца года'}</Text>
          <BalanceBar left={remain} limit={full.limit} />
          <View style={st.line}>
            <Text style={st.caption}>Проценты <Text style={st.strong}>{money(display.paid)}</Text></Text>
            <Text style={st.caption}>{annual.limitEstimated ? '~ Лимит' : 'Лимит'} <Text style={st.strong}>{money(full.limit)}</Text></Text>
          </View>

          {agent && !future && <>
            <View style={st.sep} />
            <View style={st.brackets}>
              <View style={st.current}>
                <View style={st.date}>
                  <Text style={st.caption}>НДФЛ · оценка</Text>
                  {info('Как определяется ставка', help, () => setHelp(v => !v))}
                </View>
                <Text style={[st.hero, st.accent]}>{position ? position.rate + '%' : '—'}</Text>
              </View>
              <View style={st.next}>
                {position?.leftRub !== undefined ? <>
                  <Text style={st.caption}>До {position.nextRate}%</Text>
                  <Text style={st.value} numberOfLines={1} adjustsFontSizeToFit>{rub(position.leftRub)}</Text>
                  {!atEnd && <Text style={st.note}>{stepLabel ? 'Ориентир · ' + stepLabel.toLowerCase() : 'До конца года без перехода'}</Text>}
                </> : position?.baseRub !== undefined ? <Text style={st.note}>Верхняя ступень</Text>
                  : year === current ? <Pressable onPress={settings} hitSlop={10} accessibilityRole="button">
                    <Text style={st.link}>{position ? 'По данным из настроек' : 'Уточнить доход'}</Text>
                  </Pressable> : <Text style={st.note}>Нет суммы дохода</Text>}
              </View>
            </View>
            {help && <View style={st.details}>
              {position?.baseRub !== undefined && <>
                <Step label="Прочий доход · оценка" value={rub(position.other)} />
                <Step label="Общая база на дату" value={rub(position.baseRub)} />
              </>}
              <Text style={st.note}>Доход вне портфеля распределён по месяцам равномерно. Реальные даты выплат могут сдвинуть переход. Без суммы дохода дату определить нельзя.</Text>
              <Text style={st.note}>Только часть базы свыше 2,4 млн ₽ облагается по ставке 15%. Свыше 5 млн ₽ ставка растёт до 18%, свыше 20 млн ₽ до 20%, свыше 50 млн ₽ до 22%.</Text>
              {year === current && <Pressable onPress={settings} hitSlop={6}><Text style={st.link}>Уточнить доход</Text></Pressable>}
            </View>}
          </>}
        </Card>

        <Card style={st.card}>
          <Pressable style={st.line} onPress={() => setExpanded(v => !v)} accessibilityRole="button"
            accessibilityState={{ expanded }} accessibilityLabel={yearTitle + '. Расчёт налога'}>
            <Text style={st.title}>{yearTitle}</Text>
            <MaterialIcons name={expanded ? 'expand-less' : 'expand-more'} size={22} color={tokens.accent.base} />
          </Pressable>
          <View style={st.totals}>
            <View style={st.cell}>
              <Text style={st.caption}>{past ? 'Удержано · оценка' : 'Удержат за год'}</Text>
              <Text style={st.value} numberOfLines={1} adjustsFontSizeToFit>{money(held)}</Text>
            </View>
            <View style={st.cell}>
              <Text style={st.caption}>Доплата в ФНС</Text>
              <Text style={[st.value, full.toPay > 0 && st.accent]} numberOfLines={1} adjustsFontSizeToFit>{money(full.toPay)}</Text>
            </View>
          </View>
          {full.toPay >= 0.5 && <Text style={st.note}>Срок уплаты до {formatDateFull(annual.dueDate)}</Text>}
          {hasSlice && <View style={st.slice}>
            <Text style={st.caption}>{past || (asOf && asOf < today) ? 'Удержано' : 'Уже удержано'}</Text>
            <Text style={st.strong}>≈ {money(point.withheld + point.platform.tax)}</Text>
          </View>}
          {expanded && <View style={st.details}>
            {hasSlice && <>
              <Step label="Доход на дату" value={money(point.paid + point.platform.income)} />
              {(!agent || position) && <Step label="Доплата на дату · оценка" value={money(position?.toPay ?? point.toPay)} />}
              <View style={st.divider} />
            </>}
            <Step label="Доход за год до налога" value={money(full.paid + full.platform.income)} />
            {!!full.carry && <Step label="Перенос прошлых лет" value={money(full.carry)} />}
            <Step label="Облагаемые проценты" value={money(full.base)} />
            {full.platform.income > 0 && <Step label="Доход вне лимита" value={money(full.platform.income)} />}
            <Step label={past ? 'Ставки за год' : 'Прогноз ставок за год'} value={formatRates(annual.rates)} />
            <Step label="НДФЛ за год" value={money(full.tax + full.platform.tax)} />
            {agent && <Step label="Удержания банков" value={money(full.withheld)} />}
            {full.platform.income > 0 && <Step label="Удержания площадок" value={money(full.platform.tax)} />}
            <Text style={st.note}>Учитываем выплаты по известным договорам, ставкам и операциям. ≈ — удержания банков и площадок с начала года по выбранную дату. Если фактических сумм нет, используем расчётные. Сумму и статус платежа проверьте в уведомлении ФНС.</Text>
            {agent ? <>
              <Text style={st.note}>ФНС вычитает общий лимит один раз. В годовом расчёте доход портфеля прибавляется к прочим доходам за весь год. Без суммы дохода используем оценку по настройкам.</Text>
              <Text style={st.note}>Перенос лимита учитывается для одного длинного вклада без других вкладов в прошлые годы.</Text>
            </> : <Text style={st.note}>До 2027 года банки не удерживали налог с процентов. Его рассчитывала ФНС по итогам года.</Text>}
            {full.platform.income > 0 && <Text style={st.note}>Купоны и ЦФА не расходуют лимит. Не включайте их повторно в прочий доход.</Text>}
            {hasFX && <Text style={st.note}>Для валютных выплат оценка приблизительная. Сверьте курс ЦБ на дату выплаты.</Text>}
          </View>}
          {full.withheld > full.tax + 0.01 && <Text style={st.note}>Возможна переплата. Уточните возврат в ФНС.</Text>}
        </Card>
        {previous && previous.full.toPay >= 0.5 && previous.dueDate >= today && (
          <Pressable style={[st.line, st.previous]} onPress={() => selectYear(previous.year)} accessibilityRole="button">
            <Text style={st.label}>За {previous.year} · до {formatDateFull(previous.dueDate)}</Text>
            <Text style={st.title} numberOfLines={1} adjustsFontSizeToFit>~ {money(previous.full.toPay)}</Text>
            <MaterialIcons name="chevron-right" size={18} color={tokens.text.secondary} />
          </Pressable>
        )}

        {agent && <>
          <View style={st.section}>
            <Text style={textRole.sectionTitle}>Лимиты по банкам</Text>
            {info('Как банки удерживают налог', bankHelp, () => setBankHelp(v => !v))}
          </View>
          {bankHelp && <Text style={st.note}>Каждый банк удерживает 13% с процентов сверх своего лимита независимо от ступени НДФЛ. ФНС учитывает все банки вместе, поэтому доплата возможна даже без удержаний. Для лимита берём максимальную ключевую ставку на первое число месяца за {year - 1} год и умножаем её на 1 млн ₽. Вклады и счета объединены по площадке. Разные записи одного банка считаются отдельно.</Text>}
          {hasUnknownBank && <Text style={st.note}>У части вкладов не указан банк. Они учтены в общем лимите.</Text>}
          {!banks.length && !hasUnknownBank && <Text style={st.note}>Нет вкладов и счетов с облагаемыми процентами</Text>}
          {banks.map(b => {
            const open = bankOpen === b.org.id;
            const left = future ? Math.max(0, full.limit - b.annualPaid) : b.remaining;
            const crossed = b.crossing && b.crossing < edge;
            return (
              <Card key={b.org.id} style={st.bank} padded={false}>
                <Pressable style={st.bankBody} onPress={() => setBankOpen(open ? undefined : b.org.id)}
                  accessibilityRole="button" accessibilityState={{ expanded: open }}>
                  <View style={st.line}>
                    <OrgLogo color={b.org.color} logo={b.org.logo} imageUri={b.org.customImageUri} size={40} radius={14} />
                    <Text style={[st.title, st.cell]} numberOfLines={1}>{b.org.name}</Text>
                    <Text style={textRole.rowAmountSm}>{money(left)}</Text>
                    <MaterialIcons name={open ? 'expand-less' : 'expand-more'} size={18} color={tokens.text.tertiary} />
                  </View>
                  <BalanceBar left={left} limit={full.limit} />
                  <View style={st.line}>
                    <Text style={st.caption}>{future ? 'Остаток на конец года' : 'Остаток лимита'}</Text>
                    <Text style={st.caption}>{b.crossing
                      ? (crossed || past ? 'Превышен ' : '~ Превышение ') + formatDateTiny(b.crossing)
                      : past || left < 0.005 ? 'Без превышения' : 'Хватит до конца года'}</Text>
                  </View>
                </Pressable>
                {open && <View style={st.bankDetails}>
                  {!future && <>
                    <Step label="Проценты на дату" value={money(b.paid)} />
                    <Step label="Удержано · оценка" value={money(b.held)} />
                  </>}
                  {!atEnd && <>
                    <Step label={past ? 'Проценты за год' : 'Прогноз процентов'} value={money(b.annualPaid)} />
                    <Step label={past ? 'Удержания за год' : 'Прогноз удержаний'} value={money(b.annualHeld)} />
                  </>}
                  <Text style={st.note}>Банк удерживает 13% только с суммы сверх {money(full.limit)}.</Text>
                </View>}
              </Card>
            );
          })}
        </>}
      </ScrollView>
    </ScreenBackground>
  );
}

const st = StyleSheet.create({
  yearText: { fontSize: tokens.typography.label, lineHeight: 16, fontFamily: font.medium, letterSpacing: -0.14 },
  tabContent: { flexGrow: 1 },
  tabs: { flexGrow: 1, gap: 2, padding: 3, borderRadius: tokens.radius.pill, backgroundColor: tokens.surface.tabOff },
  chip: { alignItems: 'center', justifyContent: 'center', flexGrow: 1, minWidth: 64, height: 36, paddingHorizontal: tokens.spacing.tight, borderRadius: tokens.radius.pill },
  previous: { paddingHorizontal: tokens.spacing.lg, paddingTop: tokens.spacing.md, minHeight: 44 },
  card: { marginTop: tokens.spacing.md },
  hero: { ...textRole.heroValueSm, color: tokens.text.primary, letterSpacing: -0.6, marginTop: 2 },
  title: { ...textRole.rowTitle, fontFamily: font.semibold },
  caption: { ...textRole.blockLabel, flexShrink: 1 },
  strong: { ...textRole.rowSubtitle, fontFamily: font.semibold, color: tokens.text.primary },
  line: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: tokens.spacing.sm },
  date: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.xs },
  label: { ...textRole.rowSubtitle, color: tokens.text.secondary, flex: 1 },
  amount: { ...textRole.rowTitle, flexShrink: 1, maxWidth: '55%' },
  note: { ...textRole.rowSubtitle, color: tokens.text.secondary, lineHeight: 17, marginTop: 3 },
  link: { ...textRole.rowSubtitle, color: tokens.accent.base, fontFamily: font.medium },
  sep: { height: 1, backgroundColor: tokens.surface.hairline, marginVertical: tokens.spacing.md },
  divider: { height: 1, backgroundColor: tokens.surface.hairline },
  track: { height: 7, borderRadius: 4, backgroundColor: hexToRgba(tokens.value.tax, 0.12), overflow: 'hidden', marginVertical: tokens.spacing.sm },
  fill: { height: 7, borderRadius: 4 },
  brackets: { flexDirection: 'row', gap: tokens.spacing.lg, paddingVertical: tokens.spacing.xs },
  current: { flex: 4 },
  next: { flex: 5, justifyContent: 'center' },
  value: { ...textRole.blockValue, color: tokens.text.primary, marginTop: 4 },
  accent: { color: tokens.value.tax },
  totals: { flexDirection: 'row', gap: tokens.spacing.md, marginTop: tokens.spacing.md },
  cell: { flex: 1 },
  slice: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: tokens.spacing.sm,
    borderTopWidth: 1, borderTopColor: tokens.surface.hairline, marginTop: tokens.spacing.md, paddingTop: tokens.spacing.md },
  details: { gap: tokens.spacing.sm, marginTop: tokens.spacing.md },
  section: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: tokens.spacing.xl, marginBottom: tokens.spacing.xs },
  bank: { marginTop: tokens.spacing.sm },
  bankBody: { paddingHorizontal: tokens.spacing.lg, paddingVertical: tokens.spacing.md },
  bankDetails: { paddingHorizontal: tokens.spacing.lg, paddingBottom: tokens.spacing.md, gap: tokens.spacing.sm },
});
