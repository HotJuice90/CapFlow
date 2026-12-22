import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import type { CurrencyCode } from '@/domain/types';
import type { HistoryRow } from '@/state/history';
import { Card } from '@/components/Card';
import { OrgLogo } from '@/components/BankLogo';
import { tokens, hexToRgba, rowText, textRole } from '@/theme';
import { formatMoney, formatPercent } from '@/format';
import { formatDateTiny } from '@/format/date';
import { tapBuzz } from '@/lib/haptics';

const ICON_BY_TYPE = {
  deposit: 'bank-outline',
  savings: 'piggy-bank-outline',
  bond: 'certificate-outline',
  dfa: 'chart-line',
} as const;

/** «40% дохода»; ноль и минус доли не имеют. */
function shareLabel(share: number): string | null {
  if (share <= 0) return null;
  return share < 0.01 ? 'меньше 1%' : `${Math.round(share * 100)}% дохода`;
}

/**
 * Подпись плашки без мест переноса: Android переносил её по пробелу или после
 * тире, и вторая строка срезалась («17 сен –»). После тире нужен ещё и U+2060:
 * один неразрывный пробел там перенос не запрещает.
 */
function glue(label: string): string {
  return label.replace(/ /g, '\u00A0').replace(/–/g, '–\u2060');
}

/** Когда актив работал: «весь год», «с 5 мар» у живущего сейчас, иначе «5 мар – 22 дек». */
function lifeLabel({ from, to }: HistoryRow, ongoing: boolean): string {
  if (from.endsWith('-01-01') && to.endsWith('-12-31')) return 'весь год';
  if (ongoing) return `с ${formatDateTiny(from)}`;
  return from === to ? formatDateTiny(to) : `${formatDateTiny(from)} – ${formatDateTiny(to)}`;
}

/**
 * Инструмент в истории года — каркас строки актива (AssetRow), но числа про год:
 * справа доход до налога и доля, ниже средняя ставка, отрезок жизни и налог.
 * «Чистыми» тут нет: доход по начислению, налог по выплате (см. state/history.ts).
 */
export function HistoryRowCard({ row, currency, ongoing }: {
  row: HistoryRow;
  currency: CurrencyCode;
  /** Год идёт, и актив ещё работает. */
  ongoing: boolean;
}) {
  const router = useRouter();
  const { asset, instrument, organization, earned, tax } = row;
  const orgName = organization?.name ?? 'Удалённая площадка';
  const share = shareLabel(row.share);
  const money = (v: number) => formatMoney(v, { currency, kopecks: 'hide' });
  const loss = earned <= -0.5;

  return (
    <Card>
      <Pressable
        style={({ pressed }) => pressed && styles.pressed}
        // Карточка актива без площадки не открывается (findAssetView).
        disabled={!organization}
        onPress={() => { tapBuzz(); router.push(`/asset/${asset.id}`); }}
      >
        <View style={styles.top}>
          <OrgLogo
            color={organization?.color ?? tokens.accent.base}
            logo={organization?.logo}
            imageUri={organization?.customImageUri}
            size={44}
            radius={16}
            variant="solid"
            fallbackIcon={ICON_BY_TYPE[instrument.typeId] ?? 'bank-outline'}
          />
          <View style={styles.middle}>
            <Text style={rowText.title} numberOfLines={2}>{asset.title || instrument.name}</Text>
            <Text style={rowText.subtitle} numberOfLines={1}>
              {asset.currency === currency ? orgName : `${orgName} · ${asset.currency}`}
            </Text>
          </View>
          <View style={styles.right}>
            <Text style={[styles.amount, loss && styles.amountLoss]} numberOfLines={1}>
              {earned >= 0.5 ? '+' : ''}{money(earned)}
            </Text>
            {share ? <Text style={styles.share} numberOfLines={1}>{share}</Text> : null}
          </View>
        </View>

        <View style={styles.pillRow}>
          {row.avgRate > 0 ? (
            <View style={[styles.pill, styles.pillRate]}>
              <Text style={[styles.pillText, styles.pillRateText]}>{formatPercent(row.avgRate)}</Text>
            </View>
          ) : null}
          <View style={styles.pill}>
            <Text style={styles.pillText}>{glue(lifeLabel(row, ongoing))}</Text>
          </View>
          {row.closedInYear ? (
            <View style={styles.pill}>
              <Text style={styles.pillText}>Закрыт</Text>
            </View>
          ) : null}
          {tax >= 1 ? (
            <View style={[styles.pill, styles.pillTax]}>
              <Text style={[styles.pillText, styles.pillTaxText]}>{glue(`налог ${money(tax)}`)}</Text>
            </View>
          ) : null}
        </View>
      </Pressable>
    </Card>
  );
}

// Стили — как в AssetRow: там же объяснено, почему они такие.
const styles = StyleSheet.create({
  pressed: { opacity: 0.6 },
  top: { flexDirection: 'row', alignItems: 'flex-start' },
  middle: { flex: 1, marginLeft: tokens.spacing.md, marginRight: tokens.spacing.sm },
  right: { alignItems: 'flex-end' },
  amount: { ...textRole.rowAmount, color: tokens.value.earned },
  amountLoss: { color: tokens.value.outflow },
  share: { ...textRole.rowSubtitle, marginTop: 2 },

  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 4, marginTop: 14 },
  pill: {
    backgroundColor: '#F9FAFF',
    borderRadius: tokens.radius.pill,
    paddingHorizontal: tokens.spacing.tight,
    paddingVertical: 5,
  },
  pillText: { ...textRole.pill, color: tokens.text.tertiary },
  pillRate: { backgroundColor: hexToRgba(tokens.accent.base, 0.1), paddingHorizontal: 8 },
  pillRateText: { color: tokens.accent.base },
  pillTax: { backgroundColor: hexToRgba(tokens.value.tax, 0.12), marginLeft: 'auto' },
  pillTaxText: { color: tokens.value.tax },
});
