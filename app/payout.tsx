import { localDay } from '@/domain/iis';
import { NumberField } from '@/components/form/fields';
import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, StatusBar, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useData } from '@/state/DataContext';
import { convert, payoutDetails, buildAssetViews, type PayoutDetails } from '@/state/selectors';
import { getPayoutSheet } from '@/lib/payoutSheet';
import { OrgLogo } from '@/components/BankLogo';
import { actionBuzz, successBuzz } from '@/lib/haptics';
import { tokens, font, hexToRgba } from '@/theme';
import { formatMoney } from '@/format';
import { formatDateShort } from '@/format/date';
import type { AssetView } from '@/domain/types';

/**
 * Выплата процентов: что набежало за период и что с этим делать.
 *
 * Банк в этот день причисляет проценты к тому же счёту, и дальше они тоже
 * приносят доход — это и есть «оставить», поведение по умолчанию. Но у многих
 * счетов надбавка действует только до определённой суммы, и всё сверх работает
 * по базовой ставке: тогда проценты выгоднее забрать.
 *
 * Выплат за день может быть несколько — решаем по каждой отдельно, но в один
 * заход: разводить это по разным экранам значит заставить человека вернуться.
 *
 * Налог до 2027 года справочный: банк его не удерживает, он уходит в годовой
 * расчёт. С 2027 — сколько банк удержит с этой выплаты (payoutTax): пока его
 * лимит не выбран, ноль.
 */
export default function PayoutSheet() {
  const items = getPayoutSheet();
  const { data, recordPayout } = useData();

  useEffect(() => {
    if (items.length === 0) router.back();
  }, [items.length]);

  const views = useMemo(() => buildAssetViews(data), [data]);
  const rows = useMemo(
    () =>
      items
        .map((it) => ({
          details: payoutDetails(data, it.assetId, it.date),
          view: views.find((v) => v.asset.id === it.assetId),
        }))
        .filter((r): r is { details: PayoutDetails; view: AssetView } => !!r.details && !!r.view),
    [items, data, views],
  );

  if (rows.length === 0) return null;

  const cur = data.settings.defaultCurrency;
  const total = rows.reduce((sum, r) => sum + convert(r.details.amount, r.view.asset.currency, data), 0);
  const totalTax = rows.reduce((sum, r) => sum + convert(r.details.tax, r.view.asset.currency, data), 0);
  const many = rows.length > 1;
  const date = rows[0].details.date;

  const decide = async (r: { details: PayoutDetails; view: AssetView }, action: 'keep' | 'wallet' | 'undo', withheld: number) => {
    if (r.details.locked || withheld < 0 || withheld > r.details.amount) return;
    action === 'wallet' ? successBuzz() : actionBuzz();
    await recordPayout({
      assetId: r.details.assetId,
      date: r.details.date,
      action,
      amount: r.details.amount, withheld, previousId: r.details.record?.id,
      currency: r.details.currency,
      comment: `Проценты: ${r.view.asset.title || r.view.instrument.name}`,
    });
    // Пока решены не все — шит оставляем открытым: человек пришёл разобрать
    // выплаты этого дня целиком.
    if (rows.every((x) => x === r || x.details.record)) router.back();
  };

  return (
    <View style={st.sheet}>
      <StatusBar barStyle="dark-content" />
      <View style={st.grabber} />

      <Text style={st.title}>Выплата процентов</Text>
      <Text style={st.period}>
        {many ? `${rows.length} ${pluralAccounts(rows.length)} · ` : ''}
        {formatDateShort(date)}
      </Text>
      {many ? (
        <View style={st.totalRow}>
          <Text style={st.total} numberOfLines={1} adjustsFontSizeToFit>
            +{formatMoney(total, { currency: cur, kopecks: 'hide' })}
          </Text>
          <Text style={st.totalTax} numberOfLines={1}>
            налог {formatMoney(totalTax, { currency: cur, kopecks: 'hide' })}
          </Text>
        </View>
      ) : null}

      {rows.map((r) => (
        <PayoutBlock
          key={r.details.assetId}
          row={r}
          compact={many}
          onDecide={decide}
          onOpenAsset={() => {
            // Экран актива поверх ещё не закрытого шита не показывается —
            // тот же приём, что в runSheetAction: сначала закрыть, потом идти.
            router.back();
            setTimeout(() => router.push(`/asset/${r.details.assetId}`), 80);
          }}
        />
      ))}

      <Text style={st.hint}>
        Изменение решения обновит связанную запись в свободных деньгах.
      </Text>
    </View>
  );
}

function pluralAccounts(n: number): string {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'счёт';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'счёта';
  return 'счетов';
}

function PayoutBlock({
  row, compact, onDecide, onOpenAsset,
}: {
  row: { details: PayoutDetails; view: AssetView };
  compact: boolean;
  onDecide: (r: { details: PayoutDetails; view: AssetView }, action: 'keep' | 'wallet' | 'undo', withheld: number) => void;
  onOpenAsset: () => void;
}) {
  const { details, view } = row;
  const money = (v: number) => formatMoney(v, { currency: details.currency, kopecks: 'hide' });
  const name = view.asset.title || view.instrument.name;
  const chosen = details.record?.action;
  const [held, setHeld] = useState<number | undefined>(Math.round(details.tax * 100) / 100);
  const valid = held !== undefined && held >= 0 && held <= details.amount;
  const past = !!view.asset.payoutsSince && details.date < view.asset.payoutsSince;
  const future = details.date > localDay();
  const canAdjust = details.date >= '2027-01-01' || !!view.asset.taxWithheldByBank;

  return (
    <View style={[st.block, compact && st.blockCompact]}>
      <Pressable style={st.head} onPress={onOpenAsset} hitSlop={6}>
        <OrgLogo
          color={view.organization.color}
          logo={view.organization.logo}
          imageUri={view.organization.customImageUri}
          size={26}
          variant="bare"
        />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={st.name} numberOfLines={1}>{name}</Text>
          <Text style={st.sub} numberOfLines={1}>с {formatDateShort(details.periodStart)}</Text>
        </View>
        {/* Налог — под суммой, а не в подписи слева: там он первым и обрезался,
            хотя подпись про период короткая и места ей хватает. */}
        <View style={st.amountCol}>
          <Text style={st.amount} numberOfLines={1}>+{money(details.amount)}</Text>
          <Text style={st.amountTax} numberOfLines={1}>налог {money(details.tax)}</Text>
        </View>
        <MaterialCommunityIcons name="chevron-right" size={18} color={tokens.text.tertiary} />
      </Pressable>

      {!past && !future && !details.locked && canAdjust && <>
        <NumberField label="Фактически удержано" value={held} onChange={setHeld} grouped />
        <Text style={st.sub}>{valid ? 'Получено ' + money(details.amount - (held ?? 0)) : 'Проверьте сумму удержания'}</Text>
      </>}
      {details.record?.withheld !== undefined && <Pressable onPress={() => onDecide(row, 'undo', 0)}>
        <Text style={st.hint}>Отменить выплату и связанное зачисление</Text>
      </Pressable>}
      {past ? <Text style={st.hint}>До начала учёта выплат</Text> : future ? <Text style={st.hint}>Прогноз. Подтвердить можно в день выплаты.</Text> : details.locked ? (
        <View style={st.done}>
          <MaterialCommunityIcons name="check-circle-outline" size={18} color={tokens.semantic.positive} />
          <Text style={st.doneText}>Переведено в свободные деньги</Text>
        </View>
      ) : (
        <View style={st.choices}>
          <ChoiceButton
            icon="piggy-bank-outline"
            label="Оставить"
            active={chosen === 'keep'}
            onPress={() => valid && onDecide(row, 'keep', held ?? 0)}
          />
          <ChoiceButton
            icon="wallet-outline"
            label="В свободные"
            active={chosen === 'wallet'}
            onPress={() => valid && onDecide(row, 'wallet', held ?? 0)}
          />
        </View>
      )}
    </View>
  );
}

function ChoiceButton({
  icon, label, active, onPress,
}: {
  icon: string; label: string; active: boolean; onPress: () => void;
}) {
  return (
    <Pressable
      style={({ pressed }) => [st.choice, active && st.choiceActive, pressed && st.choicePressed]}
      onPress={onPress}
    >
      <MaterialCommunityIcons
        name={icon as never}
        size={18}
        color={active ? tokens.text.inverse : tokens.accent.base}
      />
      <Text style={[st.choiceText, active && st.choiceTextActive]}>{label}</Text>
    </Pressable>
  );
}

const st = StyleSheet.create({
  sheet: { backgroundColor: tokens.surface.white, paddingHorizontal: tokens.spacing.sheet, paddingTop: 8, paddingBottom: 24 },
  grabber: { width: 40, height: 4, borderRadius: tokens.radius.grabber, backgroundColor: '#E5E8EE', alignSelf: 'center', marginBottom: 14 },

  title: { fontFamily: font.semibold, fontSize: 20, lineHeight: 22, letterSpacing: -0.2, color: tokens.text.primary },
  period: { fontSize: tokens.typography.label, lineHeight: 17, color: tokens.text.tertiary, marginTop: 4 },
  totalRow: { flexDirection: 'row', alignItems: 'baseline', gap: tokens.spacing.md, marginTop: tokens.spacing.sm },
  total: { flexShrink: 1, fontSize: 26, lineHeight: 30, fontFamily: font.semibold, color: tokens.semantic.positive, letterSpacing: -0.5 },
  totalTax: { fontSize: 15, lineHeight: 18, fontFamily: font.medium, color: tokens.value.forecast },

  block: {
    backgroundColor: hexToRgba(tokens.accent.base, 0.05),
    borderRadius: tokens.radius.md,
    paddingHorizontal: tokens.spacing.lg,
    paddingVertical: 14,
    marginTop: tokens.spacing.md,
  },
  blockCompact: { marginTop: tokens.spacing.tight },
  head: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.sm },
  name: { fontFamily: font.semibold, fontSize: 16, lineHeight: 18, color: tokens.text.primary },
  sub: { fontSize: 12, lineHeight: 16, color: tokens.text.tertiary, marginTop: 2 },
  amountCol: { alignItems: 'flex-end' },
  amount: { fontSize: 18, lineHeight: 22, fontFamily: font.semibold, color: tokens.semantic.positive },
  amountTax: { fontSize: 12, lineHeight: 15, color: tokens.value.forecast, marginTop: 2 },

  choices: { flexDirection: 'row', gap: tokens.spacing.sm, marginTop: tokens.spacing.md },
  choice: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6,
    borderRadius: tokens.radius.pill,
    backgroundColor: tokens.surface.white,
    borderWidth: 1, borderColor: hexToRgba(tokens.accent.base, 0.25),
    paddingVertical: tokens.spacing.tight,
  },
  choiceActive: { backgroundColor: tokens.accent.base, borderColor: tokens.accent.base },
  choicePressed: { opacity: 0.6 },
  choiceText: { fontFamily: font.semibold, fontSize: 14, lineHeight: 16, color: tokens.accent.base },
  choiceTextActive: { color: tokens.text.inverse },

  done: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.sm, marginTop: tokens.spacing.md },
  doneText: { flexShrink: 1, fontSize: 14, lineHeight: 18, color: tokens.text.secondary },

  hint: { fontSize: 12, lineHeight: 16, color: tokens.text.tertiary, marginTop: tokens.spacing.lg },
});
