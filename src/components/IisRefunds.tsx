import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { DateField, NumberField } from './form/fields';
import { useData } from '@/state/DataContext';
import { iisResult, localDay, validIis, type IisAccount } from '@/domain/iis';
import { estimateRefund, settingsIncome } from '@/domain/iisRefund';
import { appAlert } from '@/lib/dialog';
import { formatMoney } from '@/format';
import { formatDateFull } from '@/format/date';
import { tokens } from '@/theme';

const rub = (amount: number) => formatMoney(amount, { currency: 'RUB' });

export function IisRefunds({ account }: { account: IisAccount }) {
  const { data } = useData();
  const years = new Set(account.movements.filter(e => e.amount > 0).map(e => Number(e.date.slice(0, 4))));
  for (const entry of data.freeCapitalEntries) {
    if (entry.iisRefundYear) years.add(entry.iisRefundYear);
  }
  if (!years.size) return null;
  return (
    <View style={s.group}>
      <Text style={s.heading}>Вычет за взносы</Text>
      {[...years].sort((a, b) => b - a).map(year =>
        <RefundYear key={year} account={account} year={year} />)}
      <Text style={s.note}>Лимит 400 000 ₽ в год общий для долгосрочных сбережений. Возврат зависит от уплаченного НДФЛ и соблюдения условий вычета.</Text>
    </View>
  );
}

function RefundYear({ account, year }: { account: IisAccount; year: number }) {
  const { data, saveReceipt, saveIis } = useData();
  const receipt = data.freeCapitalEntries.find(e => e.iisRefundYear === year);
  const [mode, setMode] = useState<'inputs' | 'payment'>();
  const [amount, setAmount] = useState<number>();
  const [date, setDate] = useState(localDay());
  const [income, setIncome] = useState<number>();
  const [used, setUsed] = useState<number>();
  const inputs = account.deductions?.[year];
  const configured = settingsIncome(data.params, year);
  const taxable = inputs?.income ?? configured;
  const { annual } = iisResult(account, year);
  const { base, estimate } = estimateRefund(year, annual, taxable, inputs?.used);

  async function apply() {
    try {
      if (mode === 'inputs') {
        const next = { ...account, deductions: { ...account.deductions, [year]: { income, used } } };
        if (!validIis(next)) return appAlert('Проверьте суммы', 'Другие вычеты не могут превышать 400 000 ₽.');
        await saveIis(next);
      } else {
        if (!amount || date > localDay() || date < year + '-01-01' || amount > Number.MAX_SAFE_INTEGER / 100) {
          return appAlert('Проверьте дату и сумму поступления');
        }
        await saveReceipt(year, receipt, { date, amount });
      }
      setMode(undefined);
    } catch {
      appAlert('Не удалось сохранить данные вычета');
    }
  }

  function undo() {
    appAlert('Отменить получение?', 'Из свободных денег исчезнет только запись о возврате за ' + year + ' год.', [
      { text: 'Назад', style: 'cancel' },
      { text: 'Отменить получение', style: 'destructive', onPress: async () => {
        try {
          await saveReceipt(year, receipt);
          setMode(undefined);
        } catch {
          appAlert('Не удалось отменить получение');
        }
      } },
    ]);
  }

  return (
    <View style={s.group}>
      <Text style={s.heading}>{year} · Взносы {rub(annual)}</Text>
      {annual > 0 && <>
        <Text style={s.note}>База вычета до {rub(base)}</Text>
        <Text style={s.body}>Ориентировочный возврат ~{rub(estimate)}</Text>
        <Text style={s.note}>{taxable === undefined ? 'По ставке 13% при достаточном НДФЛ' :
          (inputs?.income === undefined ? 'Доход из настроек ' : 'Основная база до вычета ') + rub(taxable)}</Text>
      </>}
      {receipt && <Text style={s.body}>Получено {formatDateFull(receipt.date)} · {rub(receipt.amount)} в свободных деньгах</Text>}
      {!mode && <View style={s.actions}>
        {annual > 0 && <Pressable onPress={() => {
          setIncome(inputs?.income);
          setUsed(inputs?.used);
          setMode('inputs');
        }}><Text style={s.link}>Уточнить расчёт</Text></Pressable>}
        <Pressable onPress={() => {
          setAmount(receipt?.amount ?? (estimate || undefined));
          setDate(receipt?.date ?? localDay());
          setMode('payment');
        }}><Text style={s.link}>{receipt ? 'Изменить поступление' : 'Получен'}</Text></Pressable>
      </View>}
      {mode === 'inputs' && <>
        <NumberField label={'Основная налоговая база за ' + year + ' год'} grouped suffix="₽"
          hint="После других вычетов, до вычета по ИИС. Укажите 0, если облагаемого дохода нет. Оставьте пустым для автоматической оценки."
          value={income} onChange={setIncome} />
        <NumberField label="Вычеты по другим долгосрочным сбережениям" grouped suffix="₽"
          hint="Уже использованная часть общего лимита за этот год" value={used} onChange={setUsed} />
      </>}
      {mode === 'payment' && <>
        <DateField label="Дата получения" minDate={year + '-01-01'} maxDate={localDay()} value={date} onChange={setDate} />
        <NumberField label="Фактически получено" grouped suffix="₽" value={amount} onChange={setAmount} />
        {receipt && <Pressable onPress={undo}><Text style={[s.link, { color: tokens.semantic.negative }]}>Отменить получение</Text></Pressable>}
      </>}
      {mode && <View style={s.actions}>
        <Pressable onPress={apply}><Text style={s.link}>{mode === 'payment' && !receipt ? 'Зачислить в свободные деньги' : 'Сохранить'}</Text></Pressable>
        <Pressable onPress={() => setMode(undefined)}><Text style={s.link}>Отмена</Text></Pressable>
      </View>}
    </View>
  );
}

const s = StyleSheet.create({
  group: { gap: 6, marginTop: 10 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 18 },
  heading: { color: tokens.text.primary, fontSize: 16, fontWeight: '600' },
  body: { color: tokens.text.primary, fontSize: 15 },
  note: { color: tokens.text.secondary, fontSize: 14 },
  link: { paddingVertical: 10, color: tokens.accent.base, fontWeight: '600', fontSize: 15 },
});
