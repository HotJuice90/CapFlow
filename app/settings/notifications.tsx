import React from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ScreenBackground } from '@/components/ScreenBackground';
import { Card } from '@/components/Card';
import { SubHeader } from '@/components/SubHeader';
import { Toggle } from '@/components/Toggle';
import { Segmented } from '@/components/form/fields';
import { tokens, textRole } from '@/theme';
import { useReminders, updateReminders } from '@/reminders/runtime';

export default function NotificationsScreen() {
  const insets = useSafeAreaInsets();
  const { prefs, busy, ready, blocked, error } = useReminders();
  const row = (field: 'enabled' | 'maturity' | 'rate' | 'tax' | 'cbr', label: string) => (
    <Pressable accessibilityRole="switch" accessibilityState={{ checked: prefs[field] }}
      disabled={busy || !ready} style={s.row} onPress={() => void updateReminders({ [field]: !prefs[field] })}>
      <Text style={s.title}>{label}</Text>
      <Toggle interactive={false} value={prefs[field]} onChange={() => {}} />
    </Pressable>
  );
  return (
    <ScreenBackground>
      <ScrollView contentContainerStyle={{ paddingTop: tokens.spacing.screenTop, paddingHorizontal: tokens.spacing.screenH, paddingBottom: insets.bottom + 40 }}>
        <SubHeader title="Уведомления" />
        <Card>{row('enabled', 'Напоминания')}</Card>
        {blocked && <Pressable accessibilityRole="button" onPress={() => void Linking.openSettings()}>
          <Text style={s.note}>Уведомления заблокированы на устройстве.</Text>
          <Text style={s.link}>Открыть настройки приложения</Text>
        </Pressable>}
        {error && <Text style={s.note}>Не удалось обновить напоминания. Откройте приложение ещё раз.</Text>}
        {prefs.enabled && <>
          <Card style={s.card}>
            {row('maturity', 'Окончание срока актива')}
            {row('rate', 'Смена ставки по активу')}
            {row('tax', 'Срок уплаты НДФЛ')}
            {row('cbr', 'Заседания ЦБ')}
          </Card>
          <Card style={s.card}>
            <Segmented label="Когда напомнить" value={String(prefs.days)}
              options={[{ label: 'За день', value: '1' }, { label: 'За 3 дня', value: '3' }, { label: 'За 7 дней', value: '7' }]}
              onChange={v => void updateReminders({ days: Number(v) })} />
          </Card>
          <Text style={s.note}>Около 9:00 по местному времени. О смене ставки напомним, если указана дата, о налоге — если ожидается доплата.</Text>
        </>}
      </ScrollView>
    </ScreenBackground>
  );
}
const s = StyleSheet.create({
  row: { flexDirection: 'row', minHeight: 44, gap: tokens.spacing.sm, alignItems: 'center' },
  title: { ...textRole.rowTitle, flex: 1 },
  card: { marginTop: tokens.spacing.md },
  note: { ...textRole.rowSubtitle, lineHeight: 19, color: tokens.text.secondary, marginTop: tokens.spacing.md },
  link: { ...textRole.rowTitle, color: tokens.accent.base, marginTop: tokens.spacing.sm },
});
