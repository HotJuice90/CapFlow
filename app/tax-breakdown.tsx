import React, { useMemo } from 'react';
import { ScrollView, StatusBar, StyleSheet, Text, View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { OrgLogo } from '@/components/BankLogo';
import { isAgentYear } from '@/calc';
import { useData } from '@/state/DataContext';
import { analyticsSummary } from '@/state/selectors';
import { bankTaxRows, taxFreeLimitOf, taxYear } from '@/state/taxYear';
import { limitEta, limitEtaRow, limitEtaUntil } from '@/lib/taxLimit';
import { tokens, font, hexToRgba, textRole } from '@/theme';
import { formatMoney, formatPercent, formatRates } from '@/format';

/**
 * Разбивка блока «Необлагаемый лимит» (тап по карточке на главной).
 *
 * Каждая плашка — отдельный смысл, со своей иконкой и оттенком: факт (что уже
 * использовано), прогноз (что будет, если темп сохранится), доход мимо лимита
 * (налог удержат за тебя) и справка. Раньше всё шло одним потоком, и прогнозная
 * строка стояла внутри фактического столбика — он не сходился с итогом.
 */
export default function TaxBreakdown() {
  const insets = useSafeAreaInsets();
  const { year: yearParam } = useLocalSearchParams<{ year?: string }>();
  const nowYear = new Date().getFullYear();
  const asked = parseInt(yearParam ?? '', 10);
  const year = Number.isFinite(asked) && asked <= nowYear ? asked : nowYear;
  return (
    <View style={st.sheet}>
      <StatusBar barStyle="dark-content" />
      <View style={st.grabber} />
      {/* nestedScrollEnabled обязателен в formSheet на Android (см. balance-adjust). */}
      <ScrollView
        nestedScrollEnabled
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ paddingBottom: insets.bottom + tokens.spacing.lg }}
      >
        {isAgentYear(year) || year < nowYear ? <YearCalc year={year} /> : <CurrentOldYear />}
        <Text style={st.disclaimer}>Считается по вашим активам. Это оценка, а не официальный расчёт ФНС.</Text>
      </ScrollView>
    </View>
  );
}

/**
 * Год по шагам: от процентов до доплаты. Для 2027+ и для любого закрытого года.
 * Все числа — taxYear, поэтому совпадают с главной, аналитикой и историей.
 */
function YearCalc({ year }: { year: number }) {
  const { data } = useData();
  const s = useMemo(() => analyticsSummary(data), [data]);
  const ty = useMemo(() => taxYear(data, year), [data, year]);
  const cur = data.settings.defaultCurrency;
  const money = (v: number) => formatMoney(v, { currency: cur, kopecks: 'hide' });

  const current = year === new Date().getFullYear();
  const p = current ? ty.fact : ty.full;
  const banks = useMemo(() => bankTaxRows(data, p), [data, p]);
  const over = p.base > 0 || p.toPay >= 1 || (ty.agent && p.platform.income > 0);
  const remain = Math.max(0, p.limit - p.paid);
  const eta = current ? limitEta(remain, s.selfIncomePerDay, over) : null;
  const owes = p.toPay >= 1;
  const due = `до 1 декабря ${year + 1}`;
  const highRate = Math.max(...ty.rates) > 13;

  // Почему вообще есть доплата, если банки удержали: двойной лимит, ступень или оба.
  const why = ty.agent && owes
    ? [
        banks.length > 1 ? 'Каждый банк видит только свои проценты и вычитает лимит целиком. ФНС сложит всё и вычтет его один раз.' : null,
        highRate ? 'Банк не знает о других ваших доходах и берёт налог по меньшей ставке. Разницу досчитает ФНС.' : null,
      ].filter(Boolean).join(' ')
    : '';

  return (
    <>
      <Text style={st.title}>Налог на проценты</Text>
      <Text style={st.subtitle}>{current ? `С 1 января ${year} года по сегодня` : `За ${year} год`}</Text>

      <View style={[st.panel, { backgroundColor: hexToRgba(tokens.accent.base, 0.05) }]}>
        <Text style={st.heroLabel}>
          {!over ? (current ? 'Осталось без налога' : 'Налога нет') : owes ? `${current ? '~ ' : ''}Доплатить ${due}` : `Налог за ${year} год`}
        </Text>
        <Text style={[st.hero, over && { color: tokens.value.tax }]} numberOfLines={1} adjustsFontSizeToFit>
          {money(!over ? (current ? remain : 0) : owes ? p.toPay : p.withheld + (ty.agent ? p.platform.tax : 0))}
        </Text>
        {eta ? <Text style={st.heroHint}>{limitEtaUntil(eta)}</Text> : null}
        {over && !owes && ty.agent ? <Text style={st.heroHint}>По оценке доплаты нет</Text> : null}
      </View>

      <Panel tint={tokens.accent.base} icon="calculator-variant-outline" title="Как посчитали" column>
        <Step label={ty.agent ? 'Проценты по всем банкам' : 'Проценты за год'} value={money(p.paid)} />
        <Step label={`Лимит на ${year} год`} value={`− ${money(p.limit)}`} />
        {!!p.carry && <Step label="Льгота прошлых лет" value={money(p.carry)} />}
        {ty.agent && p.platform.income > 0 && <Step label="ЦФА и купоны" value={money(p.platform.income)} />}
        <Step label="Облагается" value={money(p.base + (ty.agent ? p.platform.income : 0))} strong />
        <Step label={`Налог ${formatRates(ty.rates)}`} value={money(p.tax + (ty.agent ? p.platform.tax : 0))} />
        {ty.agent && p.platform.tax > 0 && <Step label="Удержание площадок (оценка)" value={money(p.platform.tax)} />}
        {ty.agent ? <Step label="Удержали банки" value={p.withheld >= 0.5 ? `− ${money(p.withheld)}` : money(0)} /> : null}
        <Step label={`${current ? '~ ' : ''}Доплатить ${due}`} value={money(p.toPay)} strong />
        {ty.agent && p.withheld > p.tax + 0.01 && <Text style={st.note}>Удержания могут превышать расчётный налог. Сверьте итог с ФНС. Возврат в капитал не зачислен.</Text>}
        {data.assets.some(a => a.currency !== 'RUB') && <Text style={st.note}>Валютный доход оценён приблизительно. Для проверки нужен курс ЦБ на дату каждой выплаты.</Text>}
        {ty.agent && <Text style={st.note}>Перенос лимита рассчитан только для отдельного длинного вклада без других вкладов в прошлые годы. Удержания по купонам и ЦФА оценены по ставке 13%. Не дублируйте эти доходы в прочем доходе.</Text>}
        {why ? <Text style={[st.note, st.why]}>{why}</Text> : null}
        {!ty.agent && owes ? <Text style={[st.note, st.why]}>ФНС пришлёт уведомление.</Text> : null}
      </Panel>

      {ty.agent && banks.length > 0 ? (
        <Panel tint={tokens.value.tax} icon="bank-outline" title="По банкам" column>
          {banks.map((b, i) => (
            <View key={b.id} style={[st.bankRow, i > 0 && st.bankSep]}>
              <OrgLogo color={b.org?.color ?? tokens.accent.base} logo={b.org?.logo} imageUri={b.org?.customImageUri} size={26} radius={8} />
              <View style={st.bankName}>
                <Text style={st.bankTitle} numberOfLines={1}>{b.name}</Text>
                <Text style={st.colLabel} numberOfLines={1}>выплатил {money(b.paid)}</Text>
              </View>
              <Text style={st.bankValue} numberOfLines={1}>удержал {money(b.withheld)}</Text>
            </View>
          ))}
        </Panel>
      ) : null}

      {current ? (
        <Panel tint={tokens.semantic.warning} icon="calendar-month-outline" title="Прогноз на конец года">
          <Col label="~ налог" value={money(ty.full.tax + (ty.agent ? ty.full.platform.tax : 0))} />
          <View style={[st.colSep, { backgroundColor: hexToRgba(tokens.semantic.warning, 0.2) }]} />
          <Col label="~ удержат банки" value={money(ty.full.withheld)} />
          <View style={[st.colSep, { backgroundColor: hexToRgba(tokens.semantic.warning, 0.2) }]} />
          <Col label="~ доплатить" value={money(ty.full.toPay)} />
        </Panel>
      ) : null}

      {ty.full.platform.tax >= 1 ? (
        <Panel tint={tokens.category.dfa} icon="certificate-outline" title={ty.agent ? 'ЦФА и купоны · оценка удержаний' : 'Налог удержала площадка (не входит в лимит)'}>
          {current ? (
            <>
              <Col label="Налог на сегодня" value={money(p.platform.tax)} />
              <View style={[st.colSep, { backgroundColor: hexToRgba(tokens.category.dfa, 0.18) }]} />
              <Col label="~ за год" value={money(ty.full.platform.tax)} />
            </>
          ) : (
            <>
              <Col label="Доход" value={money(p.platform.income)} />
              <View style={[st.colSep, { backgroundColor: hexToRgba(tokens.category.dfa, 0.18) }]} />
              <Col label="Налог" value={money(p.platform.tax)} />
            </>
          )}
        </Panel>
      ) : null}
    </>
  );
}

/** Шаг расчёта: подпись слева, число справа. */
function Step({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <View style={st.step}>
      <Text style={[st.stepLabel, strong && st.stepStrong]} numberOfLines={1}>{label}</Text>
      <Text style={[st.stepValue, strong && st.stepStrong]} numberOfLines={1}>{value}</Text>
    </View>
  );
}

/** Текущий год по старым правилам (до 2026 включительно). */
function CurrentOldYear() {
  const { data } = useData();
  const s = useMemo(() => analyticsSummary(data), [data]);
  const cur = data.settings.defaultCurrency;
  const money = (v: number) => formatMoney(v, { currency: cur, kopecks: 'hide' });

  const year = new Date().getFullYear();
  const limit = taxFreeLimitOf(data, year);
  const over = s.selfAccrued > limit;
  const remainNow = Math.max(0, limit - s.selfAccrued);
  const eta = limitEta(remainNow, s.selfIncomePerDay, over);
  const etaRow = eta ? limitEtaRow(eta) : null;
  const overYear = s.selfAnnual - limit;
  const withheldLeft = Math.max(0, s.taxAccruedWithheld - s.taxPaidYear);
  const hasWithheld = s.taxAccruedWithheld > 0.5 || s.taxPaidYear > 0.5;
  const hasForecast = !!etaRow || overYear > 0.5;

  return (
    <>
      <Text style={st.title}>Необлагаемый лимит</Text>
      <Text style={st.subtitle}>Лимит на процентный доход в {year} году</Text>

      {/* Факт. Герой тот же, что на карточке главной, — чтобы шит открывался
          «продолжением» числа, а не новой сущностью. */}
      <View style={[st.panel, { backgroundColor: hexToRgba(tokens.accent.base, 0.05) }]}>
        <Text style={st.heroLabel}>{over ? 'Сверх лимита' : 'Осталось без налога'}</Text>
        <Text style={[st.hero, over && { color: tokens.value.outflow }]} numberOfLines={1} adjustsFontSizeToFit>
          {money(over ? s.selfAccrued - limit : remainNow)}
        </Text>
        {eta && !over ? <Text style={st.heroHint}>{limitEtaUntil(eta)}</Text> : null}
        <View style={[st.sep, { backgroundColor: hexToRgba(tokens.accent.base, 0.12) }]} />
        <View style={st.cols}>
          <Col label="Использовано" value={money(s.selfAccrued)} />
          <View style={[st.colSep, { backgroundColor: hexToRgba(tokens.accent.base, 0.12) }]} />
          <Col label={`Лимит на ${year} год`} value={money(limit)} />
        </View>
      </View>

      {hasForecast ? (
        <Panel
          tint={tokens.semantic.warning}
          icon="calendar-month-outline"
          title="Прогноз на конец года"
        >
          {etaRow ? <Col label={etaRow.label} value={etaRow.value} small /> : null}
          {overYear > 0.5 ? (
            <>
              <View style={[st.colSep, { backgroundColor: hexToRgba(tokens.semantic.warning, 0.2) }]} />
              <Col label="~ сверх лимита за год" value={money(overYear)} />
              <View style={[st.colSep, { backgroundColor: hexToRgba(tokens.semantic.warning, 0.2) }]} />
              <Col
                label="~ налог в ФНС"
                value={money(s.taxYearSelf)}
                note={`по ставке ${formatPercent(data.params.taxRate)}`}
              />
            </>
          ) : null}
        </Panel>
      ) : null}

      {hasWithheld ? (
        <Panel
          tint={tokens.value.tax}
          icon="bank-outline"
          title="Налог удержит банк (не входит в лимит)"
        >
          <Col label="Уже удержано" value={money(s.taxPaidYear)} note={`Удержано с начала ${year} года.`} />
          <View style={[st.colSep, { backgroundColor: hexToRgba(tokens.value.tax, 0.18) }]} />
          <Col label="Ещё удержат" value={money(withheldLeft)} note="С того, что уже начислено, — при выводе." />
        </Panel>
      ) : null}

      <Panel tint={tokens.semantic.positive} icon="percent" title="Как это работает?" column>
        <Text style={st.note}>
          Лимит — 1 млн ₽ × максимальная ключевая ставка года, сейчас это {money(limit)}. С 1 января
          считается заново. Процентный доход сверх лимита облагается НДФЛ {formatPercent(data.params.taxRate)}:
          банк его не удерживает, ФНС пришлёт уведомление. Налог с дохода, который в лимит не входит,
          удерживают автоматически при выводе.
        </Text>
      </Panel>
    </>
  );
}

/** Плашка со своим оттенком, иконкой и заголовком. */
function Panel({
  tint,
  icon,
  title,
  column,
  children,
}: {
  tint: string;
  icon: string;
  title: string;
  column?: boolean;
  children: React.ReactNode;
}) {
  return (
    <View style={[st.panel, { backgroundColor: hexToRgba(tint, 0.08) }]}>
      <View style={st.head}>
        <View style={[st.iconBox, { backgroundColor: hexToRgba(tint, 0.16) }]}>
          <MaterialCommunityIcons name={icon as never} size={16} color={tint} />
        </View>
        <Text style={st.headTitle} numberOfLines={2}>{title}</Text>
      </View>
      <View style={column ? undefined : st.cols}>{children}</View>
    </View>
  );
}

/** Колонка «подпись → значение (→ сноска)». */
function Col({
  label,
  value,
  note,
  small,
}: {
  label: string;
  value: string;
  note?: string;
  small?: boolean;
}) {
  return (
    <View style={st.col}>
      <Text style={st.colLabel} numberOfLines={2}>{label}</Text>
      <Text style={[st.colValue, small && st.colValueSmall]} numberOfLines={2}>{value}</Text>
      {note ? <Text style={st.colNote} numberOfLines={3}>{note}</Text> : null}
    </View>
  );
}

const st = StyleSheet.create({
  sheet: { flex: 1, backgroundColor: tokens.surface.white, paddingHorizontal: tokens.spacing.sheet, paddingTop: 8 },
  grabber: { width: 40, height: 4, borderRadius: tokens.radius.grabber, backgroundColor: '#E5E8EE', alignSelf: 'center', marginBottom: 14 },
  title: { fontFamily: font.semibold, fontSize: 20, lineHeight: 22, letterSpacing: -0.2, color: tokens.text.primary },
  subtitle: { fontSize: tokens.typography.label, lineHeight: 17, color: tokens.text.tertiary, marginTop: 4, marginBottom: tokens.spacing.lg },

  panel: { borderRadius: tokens.radius.lg, paddingHorizontal: tokens.spacing.lg, paddingVertical: tokens.spacing.lg, marginBottom: tokens.spacing.tight },
  head: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.sm, marginBottom: tokens.spacing.md },
  iconBox: { width: 28, height: 28, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  headTitle: { flexShrink: 1, fontSize: tokens.typography.label, lineHeight: 17, fontWeight: '600', color: tokens.text.primary },

  heroLabel: { fontSize: tokens.typography.label, lineHeight: 17, color: tokens.text.secondary },
  hero: { fontSize: 30, lineHeight: 34, fontWeight: '700', color: tokens.text.primary, letterSpacing: -0.6, marginTop: 2 },
  heroHint: { fontSize: tokens.typography.caption, lineHeight: 16, color: tokens.value.forecast, marginTop: 2 },
  sep: { height: 1, marginVertical: tokens.spacing.md },

  cols: { flexDirection: 'row', alignItems: 'flex-start' },
  col: { flex: 1, minWidth: 0 },
  colSep: { width: 1, alignSelf: 'stretch', marginHorizontal: tokens.spacing.md },
  colLabel: { fontSize: tokens.typography.hint, lineHeight: 15, color: tokens.text.tertiary },
  colValue: { fontSize: 17, lineHeight: 21, fontWeight: '600', color: tokens.text.primary, marginTop: 3 },
  colValueSmall: { fontSize: 15, lineHeight: 19 },
  colNote: { fontSize: 12, lineHeight: 15, color: tokens.text.tertiary, marginTop: 4 },

  step: { flexDirection: 'row', justifyContent: 'space-between', gap: tokens.spacing.md, paddingVertical: 5 },
  stepLabel: { ...textRole.rowTitle, fontFamily: font.regular, color: tokens.text.secondary, flexShrink: 1 },
  stepValue: { ...textRole.rowTitle },
  stepStrong: { fontFamily: font.semibold, color: tokens.text.primary },
  why: { marginTop: tokens.spacing.sm },
  bankRow: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.md, paddingVertical: tokens.spacing.tight },
  bankSep: { borderTopWidth: 1, borderTopColor: tokens.surface.hairline },
  bankName: { flex: 1, minWidth: 0 },
  bankTitle: { ...textRole.rowTitle },
  bankValue: { ...textRole.rowTitle },

  note: { fontSize: 13, lineHeight: 18, color: tokens.text.secondary },
  disclaimer: { ...textRole.rowSubtitle, lineHeight: 16, marginTop: tokens.spacing.xs, paddingHorizontal: tokens.spacing.lg },
});
