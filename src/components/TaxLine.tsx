import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { hexToRgba, tokens } from '@/theme';

/** Налог — строкой с иконкой: сумма и КТО платит, а не предложением оранжевым текстом. */
export function TaxLine({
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

const styles = StyleSheet.create({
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
  taxExtra: { fontSize: 12, lineHeight: 16, color: tokens.text.tertiary, marginTop: 2 },
});
