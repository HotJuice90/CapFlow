import React, { useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import Swipeable, { type SwipeableMethods } from 'react-native-gesture-handler/ReanimatedSwipeable';
import { openedSide } from '@/lib/swipe';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MaterialCommunityIcons, MaterialIcons } from '@expo/vector-icons';
import { ScreenBackground } from '@/components/ScreenBackground';
import { OrgLogo } from '@/components/BankLogo';
import { TabChip } from '@/components/TabChip';
import { useData } from '@/state/DataContext';
import { appAlert } from '@/lib/dialog';
import { tapBuzz, warnBuzz } from '@/lib/haptics';
import { ORG_TYPES, type Organization } from '@/domain/types';
import { plural } from '@/format';
import { tokens, font, hexToRgba } from '@/theme';
import { boxShadow } from '@/theme/shadow';

export const ALL = 'Все';
export type Filter = typeof ALL | (typeof ORG_TYPES)[number];
export const FILTERS: Filter[] = [ALL, ...ORG_TYPES];

export const FILTER_ICON: Record<Filter, keyof typeof MaterialCommunityIcons.glyphMap> = {
  Все: 'view-grid-outline',
  Банк: 'bank-outline',
  Агрегатор: 'compare-horizontal',
  'Платформа ЦФА': 'chart-line',
  Брокер: 'briefcase-outline',
  Другое: 'dots-horizontal-circle-outline',
};
export const FILTER_COLOR: Record<Filter, string> = {
  Все: tokens.accent.base,
  Банк: tokens.orgType['Банк'],
  Агрегатор: tokens.orgType['Агрегатор'],
  'Платформа ЦФА': tokens.orgType['Платформа ЦФА'],
  Брокер: tokens.orgType['Брокер'],
  Другое: tokens.orgType['Другое'],
};

export default function OrganizationsScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { data, deleteOrganization } = useData();
  const [activeFilter, setActiveFilter] = useState<Filter>(ALL);
  const [query, setQuery] = useState('');

  const orgs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return data.organizations.filter(
      (o) => !o.archived && (activeFilter === ALL || o.type === activeFilter) && (!q || o.name.toLowerCase().includes(q)),
    );
  }, [data.organizations, activeFilter, query]);

  const handleDelete = (org: Organization) => {
    const count = data.instruments.filter((i) => i.organizationId === org.id).length;
    if (count > 0) {
      appAlert('Нельзя удалить', `У «${org.name}» ${count} ${plural(count, ['инструмент', 'инструмента', 'инструментов'])}. Сначала удалите или перенесите ${count === 1 ? 'его' : 'их'}.`);
      return;
    }
    appAlert('Удалить площадку?', 'Действие необратимо.', [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Удалить', style: 'destructive', onPress: () => void deleteOrganization(org.id) },
    ]);
  };

  return (
    <ScreenBackground>
      <ScrollView
        contentContainerStyle={{
          paddingTop: tokens.spacing.screenTop,
          paddingHorizontal: tokens.spacing.screenH,
          paddingBottom: insets.bottom + tokens.spacing.xxl,
        }}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            <Pressable onPress={() => router.back()} hitSlop={12} style={styles.backBtn}>
              <MaterialIcons name="arrow-back-ios-new" size={20} color={tokens.text.primary} />
            </Pressable>
            <Text style={styles.headerTitle}>Площадки</Text>
          </View>
          <Pressable onPress={() => router.push('/catalog/organization')} hitSlop={12} style={styles.addBtn}>
            <MaterialIcons name="add" size={22} color={tokens.accent.base} />
          </Pressable>
        </View>

        <View style={styles.tabWrap}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabBar}>
            {FILTERS.map((t) => {
              const active = t === activeFilter;
              const color = FILTER_COLOR[t];
              return (
                <TabChip
                  key={t}
                  active={active}
                  onPress={() => setActiveFilter(t)}
                  label={t}
                  icon={<MaterialCommunityIcons name={FILTER_ICON[t]} size={16} color={active ? tokens.text.inverse : color} />}
                  chipStyle={styles.tabChip}
                  bgOff={tokens.surface.tabOff}
                  bgOn={color}
                  textStyle={styles.tabChipText}
                  textColorOff={color}
                  textColorOn={tokens.text.inverse}
                  activeFontFamily={font.semibold}
                />
              );
            })}
          </ScrollView>
        </View>

        <View style={styles.searchRow}>
          <MaterialIcons name="search" size={20} color={tokens.text.tertiary} />
          <TextInput
            style={styles.searchInput}
            value={query}
            onChangeText={setQuery}
            placeholder="Поиск по названию"
            placeholderTextColor={tokens.text.tertiary}
          />
          {query.length > 0 ? (
            <Pressable onPress={() => setQuery('')} hitSlop={8}>
              <MaterialIcons name="close" size={18} color={tokens.text.tertiary} />
            </Pressable>
          ) : null}
        </View>

        <Text style={styles.sectionTitle}>Мои площадки</Text>

        {orgs.length === 0 ? (
          <View style={styles.empty}>
            <MaterialIcons name="account-balance" size={32} color={tokens.text.tertiary} />
            <Text style={styles.emptyTitle}>Ничего не нашлось</Text>
            <Text style={styles.emptyHint}>
              {activeFilter === ALL ? 'Добавьте площадку кнопкой «+» сверху.' : 'Добавьте площадку этого типа кнопкой «+» сверху.'}
            </Text>
          </View>
        ) : (
          <View style={styles.list}>
            {orgs.map((o) => (
              <OrgRow
                key={o.id}
                org={o}
                onEdit={() => router.push(`/catalog/organization?id=${o.id}`)}
                onDelete={() => handleDelete(o)}
              />
            ))}
          </View>
        )}
      </ScrollView>
    </ScreenBackground>
  );
}

function OrgRow({
  org,
  onEdit,
  onDelete,
}: {
  org: Organization;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const swipeRef = useRef<SwipeableMethods>(null);
  const typeIcon = (FILTER_ICON as Record<string, keyof typeof MaterialCommunityIcons.glyphMap>)[org.type] ?? 'view-grid-outline';
  const typeColor = (FILTER_COLOR as Record<string, string>)[org.type] ?? tokens.accent.base;

  return (
    <Swipeable
      ref={swipeRef}
      overshootLeft={false}
      overshootRight={false}
      // Зона до срабатывания широкая (тянуть дальше) — трение среднее, чтобы
      // само движение не было ни неощутимо лёгким, ни тяжёлым. Хаптика в
      // момент срабатывания — понятная отдача о том, что действие произошло.
      friction={1.7}
      leftThreshold={72}
      rightThreshold={72}
      // Довели свайп до конца — действие сразу: вправо — редактировать, влево — удалить.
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
      {/* Тап по строке ничего не делает — редактирование и удаление только свайпом,
          чтобы не дублировать одно и то же действие двумя разными жестами. */}
      <View style={styles.row}>
        <View style={styles.rowLeft}>
          <OrgLogo color={org.color} logo={org.logo} imageUri={org.customImageUri} size={46} radius={16} bordered={false} fallbackIcon={typeIcon} />
          <Text style={styles.rowName} numberOfLines={1}>{org.name}</Text>
        </View>
        <View style={[styles.typeChip, { backgroundColor: hexToRgba(typeColor, 0.05) }]}>
          <MaterialCommunityIcons name={typeIcon} size={13} color={hexToRgba(typeColor, 0.65)} />
          <Text style={[styles.typeChipLabel, { color: hexToRgba(typeColor, 0.65) }]} numberOfLines={1}>{org.type}</Text>
        </View>
      </View>
    </Swipeable>
  );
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
  addBtn: {
    width: 44,
    height: 44,
    borderRadius: 30,
    backgroundColor: hexToRgba(tokens.surface.white, 0.5),
    borderWidth: 1,
    borderColor: hexToRgba(tokens.surface.white, 0.5),
    alignItems: 'center',
    justifyContent: 'center',
  },

  // Скролл бleedит до настоящего края экрана (минус горизонтальный паддинг
  // страницы компенсирован тут же), а не обрывается по внутреннему отступу.
  tabWrap: { marginHorizontal: -tokens.spacing.screenH, marginBottom: tokens.spacing.md },
  tabBar: { flexDirection: 'row', gap: 8, paddingHorizontal: tokens.spacing.screenH },
  tabChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.spacing.chip,
    paddingHorizontal: 14,
    paddingVertical: tokens.spacing.tight,
    borderRadius: 20,
    backgroundColor: tokens.surface.tabOff,
  },
  tabChipText: { fontFamily: font.medium, fontSize: 13 },

  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: tokens.spacing.sm,
    paddingHorizontal: 16,
    height: 48,
    borderRadius: tokens.radius.pill,
    backgroundColor: tokens.surface.rowTint,
    marginTop: 5,
    marginBottom: tokens.spacing.md,
    ...boxShadow(tokens.shadow.subtle),
  },
  searchInput: { flex: 1, fontFamily: font.regular, fontSize: tokens.typography.labelLg, color: tokens.text.primary },

  sectionTitle: {
    fontFamily: font.semibold,
    fontSize: tokens.typography.title,
    color: tokens.text.primary,
    letterSpacing: -0.2,
    marginTop: tokens.spacing.md,
    marginBottom: tokens.spacing.sm,
  },

  list: { gap: 4 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: tokens.spacing.tight,
    borderRadius: 20,
    paddingHorizontal: 11,
    paddingVertical: 11,
    backgroundColor: tokens.surface.white,
    ...boxShadow(tokens.shadow.subtle),
  },
  rowLeft: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 },
  rowName: { flex: 1, fontFamily: font.medium, fontSize: 16, color: tokens.text.primary },
  typeChip: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: tokens.spacing.tight, paddingVertical: tokens.spacing.chip, borderRadius: tokens.radius.pill },
  typeChipLabel: { fontFamily: font.medium, fontSize: 12 },

  swipeHint: { width: 88, alignItems: 'center', justifyContent: 'center' },
  swipeHintBox: { width: 40, height: 40, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },

  empty: { alignItems: 'center', paddingVertical: tokens.spacing.xxl, gap: tokens.spacing.sm },
  emptyTitle: { fontFamily: font.semibold, fontSize: 16, color: tokens.text.primary },
  emptyHint: { fontFamily: font.regular, fontSize: 13, color: tokens.text.secondary, textAlign: 'center', paddingHorizontal: tokens.spacing.xl },
});
