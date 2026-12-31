import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { IisRefunds } from './IisRefunds';
import { Card } from './Card';
import { DateField, NumberField, Segmented, TextField } from './form/fields';
import { useData } from '@/state/DataContext';
import { iisResult, localDay, validIis, type IisAccount } from '@/domain/iis';
import { appAlert } from '@/lib/dialog';
import { formatMoney } from '@/format';
import { formatDateFull } from '@/format/date';
import { tokens } from '@/theme';

const rub = (amount: number) => formatMoney(amount, { currency: 'RUB' });

export function IisCard() {
  const { data: { iis }, saveIis } = useData();
  const [editing, setEditing] = useState(false);
  const year = new Date().getFullYear();
  const result = iis && iisResult(iis, year);
  return (
    <Card style={{ marginVertical: 8 }}>
      {editing ? (
        <IisEditor account={iis} cancel={() => setEditing(false)} save={async account => {
          try {
            await saveIis(account);
            setEditing(false);
          } catch {
            appAlert('Не удалось сохранить ИИС-3', 'Повторите попытку.');
          }
        }} />
      ) : (
        <Pressable onPress={() => setEditing(true)} accessibilityRole="button" style={s.stack}>
          <Text style={s.title}>{iis ? 'ИИС-3 · ' + iis.name : '+ Добавить ИИС-3'}</Text>
          {iis && result && <>
            <Text style={s.title}>{rub(result.value)}</Text>
            <Text style={s.note}>Оценка на {formatDateFull(iis.valuations[iis.valuations.length - 1].date)}</Text>
            {result.paid > 0 && <Text style={s.body}>Результат за всё время · {rub(result.profit)}</Text>}
            <Text style={s.note}>{result.percent === null ? 'Для расчёта процента добавьте взносы' :
              result.percent.toFixed(2).replace('.', ',') + '% от суммы взносов за всё время'}</Text>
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

type Row = { key: number; date: string; amount?: number; direction: 'in' | 'out' };

function IisEditor({ account, cancel, save }: {
  account?: IisAccount;
  cancel: () => void;
  save: (account?: IisAccount) => Promise<void>;
}) {
  const today = localDay();
  const [name, setName] = useState(account?.name ?? '');
  const [opened, setOpened] = useState(account?.opened);
  const [value, setValue] = useState(account?.valuations[account.valuations.length - 1].amount);
  const [rows, setRows] = useState<Row[]>(() => (account?.movements ?? []).map((e, key) => ({
    key, date: e.date, amount: Math.abs(e.amount), direction: e.amount < 0 ? 'out' : 'in',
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
    const next: IisAccount = {
      name: name.trim(), opened, deductions: account?.deductions,
      valuations: [...(account?.valuations ?? []).filter(e => e.date < today), { date: today, amount: value }],
      movements: rows.map(row => ({ date: row.date, amount: (row.amount ?? 0) * (row.direction === 'out' ? -1 : 1) })),
    };
    if (!validIis(next)) return appAlert('Проверьте суммы и даты ИИС-3');
    void save(next);
  }

  return (
    <View style={s.stack}>
      <Text style={s.title}>ИИС-3</Text>
      <TextField label="Брокер или название счёта" value={name} onChangeText={setName} />
      <DateField label="Дата открытия" value={opened} minDate="2024-01-01" maxDate={today} onChange={setOpened} />
      <NumberField grouped label="Стоимость счёта сегодня" value={value} onChange={setValue} suffix="₽"
        hint="Укажите всю сумму у брокера с учётом операций. Изменение стоимости не считается взносом." />
      <Text style={s.note}>Результат = стоимость + снятия − взносы. Внесите все операции. Свободные деньги не изменятся.</Text>
      {rows.map(row => (
        <View key={row.key} style={s.stack}>
          <Segmented<'in' | 'out'> value={row.direction} onChange={direction => update(row.key, { direction })}
            options={[{ label: 'Пополнение', value: 'in' }, { label: 'Снятие', value: 'out' }]} />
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
      {account && <Pressable onPress={() => appAlert('Удалить ИИС-3?', 'Оценки и операции счёта будут удалены. Полученные возвраты останутся в свободных деньгах.', [
        { text: 'Отмена', style: 'cancel' },
        { text: 'Удалить', style: 'destructive', onPress: () => void save() },
      ])}><Text style={[s.action, { color: tokens.semantic.negative }]}>Удалить счёт</Text></Pressable>}
    </View>
  );
}

const s = StyleSheet.create({
  stack: { gap: 10 },
  title: { color: tokens.text.primary, fontSize: 18, fontWeight: '700' },
  body: { color: tokens.text.primary, fontSize: 15 },
  note: { color: tokens.text.secondary, fontSize: 14 },
  action: { paddingVertical: 10, color: tokens.accent.base, fontWeight: '600', fontSize: 16 },
});
