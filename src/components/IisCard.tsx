import { uid } from '@/utils/id';
import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { IisRefunds } from './IisRefunds';
import { Card } from './Card';
import { DateField, NumberField, Segmented, TextField } from './form/fields';
import { useData } from '@/state/DataContext';
import { iisResult, localDay, validIis, type IisAccount } from '@/domain/iis';
import { appAlert } from '@/lib/dialog';
import { formatMoney } from '@/format';
import { formatDateFull } from '@/format/date';
import { font, hexToRgba, tokens } from '@/theme';

const rub = (amount: number) => formatMoney(amount, { currency: 'RUB' });

type IisDefaults = { initialName?: string; organizationId?: string };

export function IisCard({ initiallyEditing = false, ...defaults }: IisDefaults & { initiallyEditing?: boolean } = {}) {
  const { data: { iis }, saveIis } = useData();
  const [editing, setEditing] = useState(initiallyEditing);
  const year = new Date().getFullYear();
  const result = iis && iisResult(iis, year);
  return (
    <Card style={{ marginVertical: 8 }}>
      {editing ? (
        <IisEditor {...defaults} account={iis} cancel={() => setEditing(false)} save={async account => {
          try {
            await saveIis(account);
            setEditing(false);
          } catch (error) {
            appAlert('Не удалось сохранить ИИС-3', error instanceof Error && error.message === 'Недостаточно свободных рублей'
              ? error.message : 'Проверьте данные и повторите попытку.');
          }
        }} />
      ) : (
        <Pressable onPress={() => setEditing(true)} accessibilityRole="button" style={s.stack}>
          <View style={s.titleRow}>
            <View style={s.typeIcon}>
              <MaterialCommunityIcons name="briefcase-outline" size={22} color={tokens.category.iis} />
            </View>
            <Text style={[s.title, { flex: 1 }]}>{iis ? 'ИИС-3 · ' + iis.name : 'Добавить ИИС-3'}</Text>
            {!iis && <MaterialCommunityIcons name="plus" size={22} color={tokens.category.iis} />}
          </View>
          {iis && result && <>
            <Text style={s.title}>{rub(result.value)}</Text>
            <Text style={s.note}>Оценка на {formatDateFull(iis.valuations[iis.valuations.length - 1].date)}</Text>
            {result.stale && <Text style={s.note}>После последней оценки были операции. Обновите стоимость для расчёта результата.</Text>}
            {!result.stale && result.paid > 0 && <Text style={s.body}>Результат за всё время · {rub(result.profit)}</Text>}
            {!result.stale && <Text style={s.note}>{result.percent === null ? 'Для расчёта процента добавьте взносы' :
              result.percent.toFixed(2).replace('.', ',') + '% от суммы взносов за всё время'}</Text>}
            <Text style={s.body}>Внесено {rub(result.paid)} · Снято {rub(result.withdrawn)}</Text>
            <Text style={s.note}>Минимальный срок истекает {formatDateFull(result.minimumDate)}</Text>
            <Text style={s.action}>Изменить стоимость и операции</Text>
          </>}
        </Pressable>
      )}
      {!editing && iis && <IisRefunds account={iis} />}
    </Card>
  );
}

type Row = { key: number; walletId?: string; date: string; amount?: number; direction: 'in' | 'out' };

function IisEditor({ account, cancel, save, initialName, organizationId }: IisDefaults & {
  account?: IisAccount;
  cancel: () => void;
  save: (account?: IisAccount) => Promise<void>;
}) {
  const today = localDay();
  const [name, setName] = useState(account?.name ?? initialName ?? '');
  const [opened, setOpened] = useState(account?.opened);
  const last = account?.valuations[account.valuations.length - 1];
  const [valuationDay, setValuationDay] = useState(last?.date ?? today);
  const [value, setValue] = useState(account?.valuations[account.valuations.length - 1].amount);
  const [rows, setRows] = useState<Row[]>(() => (account?.movements ?? []).map((e, key) => ({
    key, walletId: e.walletId, date: e.date, amount: Math.abs(e.amount), direction: e.amount < 0 ? 'out' : 'in',
  })));
  const update = (key: number, patch: Partial<Row>) =>
    setRows(prev => prev.map(row => row.key === key ? { ...row, ...patch } : row));

  function submit() {
    if (!name.trim() || !opened || value === undefined) return appAlert('Укажите название, дату открытия и стоимость');
    if (rows.some(row => !row.amount || row.date < opened || row.date > today)) {
      return appAlert('Проверьте операции', 'Укажите сумму больше нуля и дату от открытия счёта до сегодня.');
    }
    if (account && opened > account.valuations[0].date) {
      return appAlert('Проверьте дату открытия', 'Она не может быть позже первой оценки счёта.');
    }
    if (valuationDay < opened || valuationDay > today || (last && valuationDay < last.date)) {
      return appAlert('Проверьте дату оценки');
    }
    if (rows.some(row => row.walletId && row.date > valuationDay)) {
      return appAlert('Обновите оценку ИИС с учётом перевода');
    }
    if (last && value !== last.amount && last.date < today && valuationDay === last.date) {
      return appAlert('Укажите новую дату оценки', 'Предыдущая оценка сохранится в истории.');
    }
    const next: IisAccount = {
      name: name.trim(), organizationId: account ? account.organizationId : organizationId, opened, deductions: account?.deductions,
      valuations: [...(account?.valuations ?? []).filter(e => e.date < valuationDay), { date: valuationDay, amount: value }],
      movements: rows.map(row => ({ walletId: row.walletId, date: row.date, amount: (row.amount ?? 0) * (row.direction === 'out' ? -1 : 1) })),
    };
    if (!validIis(next)) return appAlert('Проверьте суммы и даты ИИС-3');
    void save(next);
  }

  return (
    <View style={s.stack}>
      <Text style={s.title}>ИИС-3</Text>
      <TextField label="Брокер или название счёта" value={name} onChangeText={setName} />
      <DateField label="Дата открытия" value={opened} minDate="2024-01-01" maxDate={today} onChange={setOpened} />
      <DateField label="Дата оценки" value={valuationDay} minDate={last?.date ?? opened ?? '2024-01-01'} maxDate={today} onChange={setValuationDay} />
      <NumberField grouped label="Стоимость счёта на дату оценки" value={value} onChange={setValue} suffix="₽"
        hint="Укажите всю сумму у брокера с учётом операций. Изменение стоимости не считается взносом." />
      <Text style={s.note}>Результат = стоимость + снятия − взносы. Внесите все операции. Перевод из свободных денег спишется при сохранении.</Text>
      {rows.map(row => (
        <View key={row.key} style={s.stack}>
          <Segmented<'in' | 'out'> value={row.direction} onChange={direction => update(row.key, { direction, walletId: direction === 'out' ? undefined : row.walletId })}
            options={[{ label: 'Пополнение', value: 'in' }, { label: 'Снятие', value: 'out' }]} />
          {row.direction === 'in' ? (
            <Segmented<'external' | 'cash'> label="Источник взноса" value={row.walletId ? 'cash' : 'external'}
              options={[{ label: 'Извне', value: 'external' }, { label: 'Из свободных денег', value: 'cash' }]}
              onChange={v => update(row.key, { walletId: v === 'cash' ? row.walletId ?? uid('iis-in-') : undefined })} />
          ) : <Text style={s.note}>Досрочное снятие может повлиять на право на вычет. Проверьте условия у брокера.</Text>}
          <DateField label="Дата операции" value={row.date} minDate={opened ?? '2024-01-01'} maxDate={today}
            onChange={date => update(row.key, { date })} />
          <NumberField grouped label="Сумма" suffix="₽" value={row.amount} onChange={amount => update(row.key, { amount })} />
          <Pressable onPress={() => setRows(prev => prev.filter(e => e.key !== row.key))}>
            <Text style={s.action}>Убрать операцию</Text>
          </Pressable>
        </View>
      ))}
      <Pressable onPress={() => setRows(prev => [...prev, { key: (prev[prev.length - 1]?.key ?? -1) + 1, date: today, direction: 'in' }])}>
        <Text style={s.action}>+ Добавить операцию</Text>
      </Pressable>
      <Pressable onPress={submit}><Text style={s.action}>Сохранить</Text></Pressable>
      <Pressable onPress={cancel}><Text style={s.action}>Отмена</Text></Pressable>
      {account && <Pressable onPress={() => appAlert('Удалить ИИС-3?', 'Оценки и операции счёта будут удалены. Списания взносов и полученные возвраты останутся в истории свободных денег.', [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Удалить', style: 'destructive', onPress: () => void save() },
      ])}><Text style={[s.action, { color: tokens.semantic.negative }]}>Удалить счёт</Text></Pressable>}
    </View>
  );
}

const s = StyleSheet.create({
  stack: { gap: 10 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: tokens.spacing.md },
  typeIcon: { width: 44, height: 44, borderRadius: 16, alignItems: 'center', justifyContent: 'center', backgroundColor: hexToRgba(tokens.category.iis, 0.06) },
  title: { color: tokens.text.primary, fontSize: 18, fontFamily: font.semibold },
  body: { color: tokens.text.primary, fontSize: 15 },
  note: { color: tokens.text.secondary, fontSize: 14 },
  action: { paddingVertical: 10, color: tokens.accent.base, fontWeight: '600', fontSize: 16 },
});
