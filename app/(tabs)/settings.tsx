import React, { useEffect, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { appAlert } from '@/lib/dialog';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { MaterialIcons } from '@expo/vector-icons';
import { ScreenBackground } from '@/components/ScreenBackground';
import { ScreenTitle } from '@/components/ScreenTitle';
import { Card } from '@/components/Card';
import { SettingsRow } from '@/components/SettingsRow';
import { openCurrencyPicker } from '@/lib/currencyPicker';
import { useData } from '@/state/DataContext';
import type { CurrencyCode } from '@/domain/types';
import { tokens } from '@/theme';
import { CURRENCY_SYMBOL, formatMoney, formatPercent } from '@/format';
import { formatDateFull } from '@/format/date';
import { exportData, exportRescue, pickBackup, restoreLogos } from '@/backup/backup';
import type { ParsedBackup } from '@/backup/format';
import { repository, type RescueCopy } from '@/storage/repository';
import { t } from '@/i18n';
import { useUpdateBadge } from '@/update/useUpdate';
import Constants from 'expo-constants';

const CURRENCIES: CurrencyCode[] = ['RUB', 'USD', 'EUR', 'TRY', 'KZT', 'BYN', 'CNY', 'INR', 'AED', 'BRL'];
const CUR_NAME: Record<CurrencyCode, string> = {
  RUB: 'Российский рубль', USD: 'Доллар США', EUR: 'Евро', TRY: 'Турецкая лира', KZT: 'Казахстанский тенге',
  BYN: 'Белорусский рубль', CNY: 'Китайский юань', INR: 'Индийская рупия', AED: 'Дирхам ОАЭ',
  BRL: 'Бразильский реал',
};

export default function SettingsScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { data, reload, updateSettings, replaceAll, hasDemo, deleteDemoData, reseedDemo } = useData();
  const version = Constants.expoConfig?.version ?? '—';
  // Тихая проверка обновлений (не чаще раза в 6 ч) — точка на строке «О приложении»,
  // чтобы про новую версию узнавать самому, а не заходить и жать кнопку наугад.
  const update = useUpdateBadge();

  /**
   * Аварийная копия появляется, когда приложение не смогло прочитать
   * сохранение (см. RESCUE_KEY в repository). Строка живёт только при её
   * наличии: в обычной жизни её быть не должно.
   */
  const [rescue, setRescue] = useState<RescueCopy | null>(null);
  useEffect(() => { void repository.readRescue().then(setRescue); }, []);

  const openCurrency = () => {
    openCurrencyPicker((code) => { void updateSettings({ defaultCurrency: code }); }, data.settings.defaultCurrency);
  };

  const doExport = async () => {
    try {
      const ok = await exportData(data);
      if (!ok) appAlert('Не удалось экспортировать', 'На этом устройстве нельзя поделиться файлом.');
    } catch {
      appAlert('Не удалось экспортировать', 'Проверьте свободное место на устройстве и повторите попытку.');
    }
  };

  const onToggleDemo = (v: boolean) => {
    if (v) { void reseedDemo(); return; }
    appAlert(t.settings.deleteDemo, t.settings.deleteDemoHint, [
      { text: t.common.cancel, style: 'cancel' },
      { text: t.common.delete, style: 'destructive', onPress: () => void deleteDemoData() },
    ]);
  };

  const doRestore = () => {
    if (!rescue) return;
    appAlert(
      'Восстановить из копии?',
      `Текущие данные будут заменены копией от ${formatDateFull(rescue.savedAt.slice(0, 10))}.`,
      [
        { text: t.common.cancel, style: 'cancel' },
        {
          text: 'Восстановить',
          onPress: async () => {
            try {
              const parsed = JSON.parse(rescue.raw) as Parameters<typeof replaceAll>[0];
              await replaceAll(parsed);
              await reload();
              // Копию убираем только после успешной записи — если разбор упал,
              // она должна остаться на месте и дать попробовать ещё раз.
              await repository.dropRescue();
              setRescue(null);
              appAlert('Готово', 'Данные восстановлены.');
            } catch {
              appAlert('Копия не читается', 'Она останется в приложении. Выгрузите её файлом и пришлите разработчику.', [
                { text: 'Закрыть', style: 'cancel' },
                { text: 'Выгрузить', onPress: () => void exportRescue(rescue.raw).catch(() => {}) },
              ]);
            }
          },
        },
      ],
    );
  };

  const applyImport = async (backup: ParsedBackup) => {
    try {
      await replaceAll(await restoreLogos(backup));
      // Дальше тот же путь, что при запуске: лого банков, налоговые годы, свежие курсы.
      await reload();
      appAlert('Готово', 'Данные импортированы.');
    } catch {
      appAlert('Не удалось импортировать', 'Повторите попытку или выберите другой файл.');
    }
  };

  // Сначала файл, потом вопрос: так видно, ЧТО именно заменит текущие данные.
  const doImport = async () => {
    try {
      const backup = await pickBackup();
      if (!backup) return;
      const from = backup.exportedAt ? `Копия от ${formatDateFull(backup.exportedAt)}. ` : '';
      const count = (d: typeof data) => d.assets.filter((a) => !a.isDemo).length;
      appAlert(
        'Заменить данные?',
        `${from}Активов в файле: ${count(backup.data)}, сейчас в приложении: ${count(data)}. Текущие данные будут заменены.`,
        [
          { text: t.common.cancel, style: 'cancel' },
          { text: 'Заменить', onPress: () => void applyImport(backup) },
        ],
      );
    } catch (e) {
      appAlert('Не удалось прочитать файл', e instanceof Error ? e.message : 'Выберите другой файл и повторите попытку.');
    }
  };

  return (
    <ScreenBackground>
      <ScrollView
        contentContainerStyle={{ paddingTop: tokens.spacing.screenTop, paddingHorizontal: tokens.spacing.screenH, paddingBottom: insets.bottom + 90 }}
        showsVerticalScrollIndicator={false}
      >
        <ScreenTitle>{t.settings.title}</ScreenTitle>

        <Group title="Данные">
          <SettingsRow icon="account-balance" color={tokens.category.dfa} label="Площадки" onPress={() => router.push('/catalog/organizations')} />
          <Divider />
          <SettingsRow icon="layers" color="#21A038" label="Инструменты" onPress={() => router.push('/catalog/instruments')} />
          <Divider />
          <SettingsRow icon="event-available" color={tokens.category.savings} label="Когда открывать счёт" onPress={() => router.push('/catalog/bank-timing' as never)} />
          <Divider />
          <SettingsRow icon="history" color={tokens.semantic.positive} label="История по годам" onPress={() => router.push('/history' as never)} />
          <Divider />
          <SettingsRow icon="archive" color={tokens.accent.base} label="Архив активов" onPress={() => router.push('/archive')} />
          <Divider />
          <SettingsRow icon="flag" color={tokens.semantic.positive} label="Цели" onPress={() => router.push('/settings/goals')} />
          <Divider />
          <SettingsRow icon="account-balance-wallet" color="#7143AE" label="Свободные деньги" onPress={() => router.push('/settings/capital')} />
          <Divider />
          <SettingsRow icon="notifications-none" color={tokens.accent.base} label="Уведомления" onPress={() => router.push('/settings/notifications')} />
        </Group>

        <Group title="Расчёты">
          <SettingsRow icon="currency-exchange" color={tokens.semantic.warning} label="Валюты и курсы" value="ЦБ РФ" onPress={() => router.push('/settings/rates')} />
          <Divider />
          <SettingsRow icon="payments" color="#21A038" label="Валюта по умолчанию" value={data.settings.defaultCurrency} onPress={openCurrency} />
          <Divider />
          <SettingsRow icon="account-balance" color="#3E63DD" label="Ключевая ставка ЦБ" value={formatPercent(data.params.keyRate)} onPress={() => router.push('/settings/key-rate')} />
          <Divider />
          <SettingsRow icon="description" color="#FF5C00" label="Налоговые параметры" onPress={() => router.push('/settings/tax')} />
          <Divider />
          <SettingsRow icon="format-list-numbered" color="#3E63DD" label="Формат данных" onPress={() => router.push('/settings/data-format')} />
        </Group>

        <Group title="Приложение">
          {rescue ? (
            <>
              <SettingsRow
                icon="restore"
                color={tokens.semantic.negative}
                label="Аварийная копия"
                value={formatDateFull(rescue.savedAt.slice(0, 10))}
                onPress={doRestore}
              />
              <Divider />
            </>
          ) : null}
          <SettingsRow icon="save-alt" color="#3E63DD" label="Экспорт данных" chevron={false} onPress={doExport} />
          <Divider />
          <SettingsRow icon="file-upload" color="#3E63DD" label="Импорт данных" chevron={false} onPress={doImport} />
          <Divider />
          <SettingsRow
            icon="science"
            color={tokens.semantic.warning}
            label="Тестовые данные"
            toggle={{ value: hasDemo, onChange: onToggleDemo }}
          />
          <Divider />
          <SettingsRow
            icon="dark-mode"
            color="#2C3654"
            label="Тёмное нижнее меню"
            toggle={{
              value: data.settings.navBar === 'dark',
              onChange: (v) => updateSettings({ navBar: v ? 'dark' : 'light' }),
            }}
          />
          <Divider />
          <SettingsRow
            icon="label-outline"
            color={tokens.accent.base}
            label="Подписи в меню"
            toggle={{
              value: data.settings.navLabels ?? false,
              onChange: (v) => updateSettings({ navLabels: v }),
            }}
          />
          {/* Тема — временно скрыта, готова только светлая. Не удалять, просто не рендерим. */}
        </Group>

        <Group title="Справка">
          <SettingsRow
            icon="info-outline"
            color={tokens.accent.base}
            label="О приложении"
            value={update ? `Есть ${update.latest}` : version}
            badge={!!update}
            onPress={() => router.push('/settings/about')}
          />
        </Group>
      </ScrollView>
    </ScreenBackground>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <>
      <Text style={styles.group}>{title}</Text>
      <Card padded={false} style={{ marginBottom: tokens.spacing.lg }}>
        <View style={{ paddingHorizontal: tokens.spacing.lg, paddingVertical: tokens.spacing.xs }}>{children}</View>
      </Card>
    </>
  );
}

function Divider() {
  return <View style={styles.divider} />;
}

const styles = StyleSheet.create({
  group: { fontSize: tokens.typography.caption, fontWeight: '700', color: tokens.text.tertiary, textTransform: 'uppercase', letterSpacing: 0.5, marginTop: tokens.spacing.md, marginBottom: tokens.spacing.sm, marginLeft: tokens.spacing.xs },
  divider: { height: 1, backgroundColor: tokens.surface.hairline, marginLeft: 46 },
  backdrop: { flex: 1, backgroundColor: 'rgba(20,30,28,0.35)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: tokens.surface.white, borderTopLeftRadius: tokens.radius.xl, borderTopRightRadius: tokens.radius.xl, padding: tokens.spacing.lg, paddingBottom: tokens.spacing.xxl },
  sheetTitle: { fontSize: tokens.typography.title, fontWeight: '600', color: tokens.text.primary, marginBottom: tokens.spacing.md },
  sheetList: { maxHeight: 440 },
  optRow: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.md, paddingVertical: tokens.spacing.md, borderBottomWidth: 1, borderBottomColor: tokens.surface.hairline },
  optSym: { width: 36, height: 36, borderRadius: 18, backgroundColor: tokens.surface.neutral, alignItems: 'center', justifyContent: 'center' },
  optSymText: { fontSize: tokens.typography.body, fontWeight: '700', color: tokens.text.primary },
  optCode: { fontSize: tokens.typography.body, fontWeight: '600', color: tokens.text.primary },
  optName: { fontSize: tokens.typography.caption, color: tokens.text.secondary, marginTop: 1 },
});
