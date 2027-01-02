import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MaterialIcons } from '@expo/vector-icons';
import { Card } from '@/components/Card';
import { NumberField, Segmented } from '@/components/form/fields';
import { ScreenBackground } from '@/components/ScreenBackground';
import { boxShadow } from '@/theme/shadow';
import { AGENT_REGIME_FROM, FLAT_RATE, SECOND_BRACKET_FROM } from '@/calc';
import { useData } from '@/state/DataContext';
import { effectiveRate } from '@/state/selectors';
import { taxYear } from '@/state/taxYear';
import { tokens, font, hexToRgba, textRole } from '@/theme';
import { formatMoney, formatPercent, formatRates } from '@/format';
import { limitBaseYear, maxKeyRateForYear, taxFreeLimitForYear } from '@/rates/keyRate';
import { tapBuzz } from '@/lib/haptics';

/** Последний год, где ставку и лимит можно задать руками. */
const MANUAL_YEAR = AGENT_REGIME_FROM - 1;

export default function TaxScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { data, updateParams } = useData();
  const cur = data.settings.defaultCurrency;
  const { params } = data;
  const money = (v: number) => formatMoney(v, { currency: cur, kopecks: 'hide' });

  const now = new Date();
  const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

  // ── С 2027 года ставку и лимит приложение знает само, вопрос один — про доход.
  const ruleYear = Math.max(AGENT_REGIME_FROM, now.getFullYear());
  const ty = useMemo(() => taxYear(data, ruleYear), [data, ruleYear]);
  const high = params.incomeOver24 ?? params.taxRate > FLAT_RATE;
  // Зарплата, с которой вместе с процентами набегает 2,4 млн.
  const baseRub = (ty.full.base + ty.full.platform.income) * effectiveRate(data, cur);
  const salaryFrom = Math.floor((SECOND_BRACKET_FROM - baseRub) / 12 / 1000) * 1000;
  const income = params.otherIncome?.year === undefined || params.otherIncome.year === ruleYear
    ? params.otherIncome : undefined;
  const basis = income?.basis ?? 'monthNet';
  const limitKeyRate = maxKeyRateForYear(data.keyRateHistory, limitBaseYear(ruleYear));

  // ── 2026 год: прежние ставка и лимит. После срока уплаты за него — свёрнуто.
  const legalLimit = useMemo(() => taxFreeLimitForYear(data.keyRateHistory, MANUAL_YEAR), [data.keyRateHistory]);
  const manual = params.taxFreeLimitManual === true;
  const [oldOpen, setOldOpen] = useState(todayIso <= `${AGENT_REGIME_FROM}-12-01`);
  // Поле держит свой текст: после «Вернуть по закону» его надо пересоздать.
  const [limitKey, setLimitKey] = useState(0);

  return (
    <ScreenBackground>
      <ScrollView
        contentContainerStyle={{ paddingTop: tokens.spacing.screenTop, paddingHorizontal: tokens.spacing.screenH, paddingBottom: insets.bottom + tokens.spacing.xl }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            <Pressable onPress={() => router.back()} hitSlop={12} style={styles.backBtn}>
              <MaterialIcons name="arrow-back-ios-new" size={20} color={tokens.text.primary} />
            </Pressable>
            <Text style={styles.headerTitle}>Налоговые параметры</Text>
          </View>
        </View>

        <Text style={[styles.section, styles.sectionFirst]}>{ruleYear} год</Text>
        <Card>
          <Text style={styles.question}>Налоговая база за год больше 2,4 млн ₽?</Text>
          <Text style={styles.questionHint}>
            {salaryFrom > 0
              ? `Это зарплата примерно от ${formatMoney(salaryFrom, { currency: 'RUB', kopecks: 'hide' })} в месяц до налога`
              : 'Доходы портфеля уже превышают порог'}
          </Text>
          <Segmented
            value={high ? 'yes' : 'no'}
            options={[{ label: 'Нет', value: 'no' }, { label: 'Да', value: 'yes' }]}
            onChange={(v) => { tapBuzz(); void updateParams({ incomeOver24: v === 'yes' }); }}
          />
          {high ? (
            <View style={styles.income}>
              <NumberField
                label="Доход вне портфеля"
                hint="Для оценки текущей ставки. Без суммы прогноз за год начинается с 15%"
                value={income?.amount || undefined}
                suffix="₽"
                grouped
                onChange={(v) => void updateParams({ otherIncome: v ? { year: ruleYear, amount: v, basis } : undefined })}
              />
              <Segmented
                value={basis}
                options={[{ label: 'В месяц на руки', value: 'monthNet' }, { label: 'За год до налога', value: 'yearGross' }]}
                onChange={(v) => { tapBuzz(); void updateParams({ otherIncome: { year: ruleYear, amount: income?.amount ?? 0, basis: v } }); }}
              />
            </View>
          ) : null}
          <View style={styles.factSep} />
          <Fact label="Прогноз ставок за год" value={formatRates(ty.rates)} />
          <Fact
            label={`Лимит на ${ruleYear} год`}
            value={`${ty.limitEstimated ? '~ ' : ''}${money(ty.full.limit)}`}
            hint={`1 млн ₽ × ${formatPercent(limitKeyRate)}, максимум ключевой за ${limitBaseYear(ruleYear)} год`}
          />
        </Card>
        <Text style={styles.footnote}>
          Доход нужен только для расчёта ставки. Он хранится на телефоне и попадает в файл экспорта.
        </Text>

        <Pressable style={styles.sectionRow} onPress={() => { tapBuzz(); setOldOpen((v) => !v); }}>
          <Text style={styles.sectionInline}>{MANUAL_YEAR} год</Text>
          <MaterialIcons name={oldOpen ? 'expand-less' : 'expand-more'} size={22} color={tokens.text.tertiary} />
        </Pressable>
        {oldOpen ? (
          <>
            <View style={styles.list}>
              <TaxRow
                label="Ставка налога"
                hint="НДФЛ на доход от вкладов"
                value={params.taxRate}
                suffix="%"
                onChange={(v) => void updateParams({ taxRate: v })}
              />
              <TaxRow
                key={limitKey}
                label="Необлагаемый лимит"
                hint={manual ? 'Задан вручную' : 'Считается по ключевой ставке'}
                value={params.taxFreeLimit}
                suffix="₽"
                onChange={(v) => void updateParams({ taxFreeLimit: v, taxFreeLimitManual: true })}
              />
            </View>

            {/* Возврат к закону нужен именно кнопкой: молча перетирать введённое
                человеком число нельзя. */}
            {manual ? (
              <Pressable
                style={styles.legalBtn}
                onPress={() => {
                  void updateParams({ taxFreeLimit: legalLimit, taxFreeLimitManual: false });
                  setLimitKey((k) => k + 1);
                }}
              >
                <MaterialIcons name="auto-fix-high" size={18} color={tokens.accent.base} />
                <Text style={styles.legalBtnText}>Вернуть по закону — {formatMoney(legalLimit, { currency: 'RUB', kopecks: 'hide' })}</Text>
              </Pressable>
            ) : null}
            <Text style={styles.footnote}>
              Действует для процентов, выплаченных до 31 декабря {MANUAL_YEAR}. С {AGENT_REGIME_FROM} года ставка и лимит считаются сами.
            </Text>
          </>
        ) : null}

        {data.assets.length > 0 ? (
          <>
            <Pressable
              style={({ pressed }) => [styles.row, styles.historyRow, pressed && styles.pressed]}
              onPress={() => { tapBuzz(); router.push('/history' as never); }}
            >
              <View style={styles.rowLeft}>
                <Text style={styles.rowLabel}>История по годам</Text>
                <Text style={styles.rowHint}>Доход и налог за каждый год</Text>
              </View>
              <MaterialIcons name="chevron-right" size={22} color={tokens.text.tertiary} />
            </Pressable>
            <Text style={styles.footnote}>
              Считается по вашим активам. Это оценка, а не официальный расчёт ФНС.
            </Text>
          </>
        ) : null}
      </ScrollView>
    </ScreenBackground>
  );
}

/** Значение, которое приложение знает само, — только чтение. */
function Fact({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <View style={styles.fact}>
      <View style={styles.factLeft}>
        <Text style={styles.factLabel}>{label}</Text>
        {hint ? <Text style={styles.factHint}>{hint}</Text> : null}
      </View>
      <Text style={styles.factValue}>{value}</Text>
    </View>
  );
}

function TaxRow({
  label,
  hint,
  value,
  suffix,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  suffix: string;
  onChange: (v: number) => void;
}) {
  const [text, setText] = useState(String(value));
  return (
    <View style={styles.row}>
      <View style={styles.rowLeft}>
        <Text style={styles.rowLabel}>{label}</Text>
        {hint ? <Text style={styles.rowHint}>{hint}</Text> : null}
      </View>
      <View style={styles.valueWrap}>
        <TextInput
          style={styles.valueInput}
          value={text}
          keyboardType="numeric"
          selectTextOnFocus
          onChangeText={(t) => {
            const norm = t.replace(',', '.').replace(/[^0-9.]/g, '');
            setText(norm);
            const n = parseFloat(norm);
            onChange(Number.isFinite(n) ? n : 0);
          }}
          textAlign="right"
          placeholder="0"
          placeholderTextColor={tokens.text.tertiary}
        />
        <Text style={styles.suffix}>{suffix}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', marginBottom: tokens.spacing.xl },
  headerLeft: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.md, flex: 1 },
  backBtn: { width: 24 },
  headerTitle: { flex: 1, fontFamily: font.semibold, fontSize: tokens.typography.header, color: tokens.text.primary, letterSpacing: -0.24 },

  sectionFirst: { marginTop: 0 },
  sectionRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    marginTop: 40, marginBottom: 14, paddingLeft: 8,
  },
  sectionInline: { ...textRole.sectionTitle },
  question: { ...textRole.rowTitle, lineHeight: 20 },
  questionHint: { ...textRole.rowSubtitle, lineHeight: 16, marginTop: 4, marginBottom: tokens.spacing.md },
  income: { marginTop: tokens.spacing.lg },
  factSep: { height: 1, backgroundColor: tokens.surface.hairline, marginTop: tokens.spacing.lg },
  fact: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.md, marginTop: tokens.spacing.lg },
  factLeft: { flex: 1, minWidth: 0 },
  factLabel: { ...textRole.rowTitle },
  factHint: { ...textRole.rowSubtitle, lineHeight: 16, marginTop: 4 },
  factValue: { ...textRole.statValue, color: tokens.text.primary },

  list: { gap: 8 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 16,
    backgroundColor: tokens.surface.rowTint,
    ...boxShadow(tokens.shadow.subtle),
  },
  rowLeft: { flex: 1, paddingRight: 12 },
  rowLabel: { fontFamily: font.medium, fontSize: 16, color: tokens.text.primary },
  rowHint: { fontFamily: font.regular, fontSize: tokens.typography.hint, color: hexToRgba(tokens.text.primary, 0.4), marginTop: 2 },
  valueWrap: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  valueInput: { fontFamily: font.semibold, fontSize: 18, color: tokens.text.primary, minWidth: 50, padding: 0 },
  suffix: { fontFamily: font.regular, fontSize: 16, color: tokens.text.tertiary },

  legalBtn: {
    flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.sm,
    alignSelf: 'flex-start',
    marginTop: tokens.spacing.md,
    marginHorizontal: tokens.spacing.tight,
    paddingHorizontal: 14, paddingVertical: tokens.spacing.tight,
    borderRadius: tokens.radius.pill,
    backgroundColor: hexToRgba(tokens.accent.base, 0.08),
  },
  legalBtnText: {
    fontFamily: font.medium,
    fontSize: tokens.typography.caption,
    lineHeight: tokens.typography.caption + 2,
    color: tokens.accent.base,
  },
  footnote: {
    fontFamily: font.regular,
    fontSize: tokens.typography.hint,
    color: hexToRgba(tokens.text.primary, 0.4),
    lineHeight: 18,
    marginTop: tokens.spacing.lg,
    paddingHorizontal: tokens.spacing.tight,
  },

  section: { ...textRole.sectionTitle, marginTop: 40, marginBottom: 14, paddingLeft: 8 },
  historyRow: { marginTop: 40 },
  pressed: { opacity: 0.6 },
});
