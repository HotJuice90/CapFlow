/**
 * Памятка «когда открывать и закрывать накопительный счёт».
 *
 * Под тремя списками источника лежит ОДНА механика — к чему банк привязывает
 * расчётный период:
 *  - к календарному месяцу, НЕ считая день открытия → выгодно открыть в
 *    последний день: первый полный месяц начнётся со следующего ('lastDay');
 *  - к календарному месяцу, считая день открытия → открывшись 30-го, сжигаешь
 *    первый период за один день, поэтому ждём 1-го ('firstDay');
 *  - к дате открытия (N расчётных периодов или N дней) → день любой ('anyDay').
 *
 * Поэтому храним именно это, а не три плоских списка: по признаку можно будет
 * отвечать на вопросы, которых в памятке нет.
 *
 * ВАЖНО: это сторонняя памятка на конкретную дату (`TIMING_AS_OF`), а не
 * условия из договора. Банки меняют правила, а список зашит в приложение и
 * обновляется только с релизом — дату показываем на экране явно.
 */

import { findBankByName } from './banks';

export type OpenWhen =
  /** В последний день месяца. */
  | 'lastDay'
  /** С 1 числа нового месяца. */
  | 'firstDay'
  /** В любой день — период считается от даты открытия. */
  | 'anyDay';

export interface BankTiming {
  /** Название площадки — как в источнике. */
  name: string;
  /** id из BANKS, если лого у нас есть. Заполняется автоматически по имени. */
  bankId?: string;
  /** Продукт, если памятка говорит про конкретный счёт, — вторая строка карточки. */
  product?: string;
  openWhen: OpenWhen;
  /** Уточнение к открытию: длина расчётного периода, оговорки по продуктам. */
  openNote?: string;
  /** Когда платят проценты — он же день, когда деньги можно выводить. */
  payout?: string;
  /** Чем закрытие отличается от общего правила. */
  closeNote?: string;
  /** Всё остальное, что важно знать по счёту. */
  note?: string;
}

/** Дата, на которую собрана памятка (источник — публичная сводка). */
export const TIMING_AS_OF = '2026-09-30';

/** Общее правило закрытия — к нему `closeNote` у банка идёт исключением. */
export const CLOSE_RULE =
  'Обычно закрывать можно в последний день месяца, после выплаты процентов. Если закрыть раньше, начисленные проценты можно потерять.';

/**
 * Правила — заголовком вперёд: экран инфографичный, и строка «Закрывать — после
 * выплаты» должна читаться без абзаца под ней. Абзац — уточнение, не суть.
 */
export const RULES: { icon: string; title: string; text: string }[] = [
  {
    icon: 'calendar-arrow-right',
    title: 'Почему дата важна',
    text: 'Слева — банки, где первый месяц начнётся со следующего дня. Справа — где день открытия уже считается месяцем: если открыть счёт 31-го, этот месяц пройдёт за один день.',
  },
  {
    icon: 'lock-clock',
    title: 'Закрывать — после выплаты',
    text: 'Обычно в последний день месяца. Если закрыть раньше, проценты за месяц можно потерять.',
  },
  {
    icon: 'bank-transfer-out',
    title: 'Выводить — в последний день',
    text: 'А по счетам с расчётными периодами — в расчётную дату: так у ПСБ и Локо-Банка.',
  },
  {
    icon: 'cash-plus',
    title: 'Мин. остаток — пополнять сразу',
    text: 'Счёт на минимальный остаток пополните в день открытия, иначе период посчитают от нуля.',
  },
];

const LAST_DAY_PAYOUT = 'В последний день месяца.';

const RAW: BankTiming[] = [
  // --- Расчётный период = календарный месяц, день открытия не в счёт ---
  { name: 'АТБ', openWhen: 'lastDay', payout: LAST_DAY_PAYOUT, closeNote: 'Закрытие в любой день, но только в офисе.' },
  { name: 'Абсолют', openWhen: 'lastDay', payout: LAST_DAY_PAYOUT },
  { name: 'Альфа-Банк', openWhen: 'lastDay', payout: LAST_DAY_PAYOUT },
  { name: 'ВТБ', openWhen: 'lastDay', payout: LAST_DAY_PAYOUT },
  { name: 'БСПБ', openWhen: 'lastDay', payout: LAST_DAY_PAYOUT },
  {
    name: 'Газпромбанк',
    openWhen: 'lastDay',
    payout: 'В 1-й рабочий день следующего месяца.',
    closeNote:
      'Вывести можно утром в последний день месяца. Закрыть — после 9 утра по местному времени, если на счёте не ноль и есть текущий счёт (не карточный).',
  },
  { name: 'Дальневосточный', openWhen: 'lastDay', payout: LAST_DAY_PAYOUT },
  { name: 'Долинск', openWhen: 'lastDay', payout: '1-го числа.' },
  { name: 'Зенит', openWhen: 'lastDay', payout: LAST_DAY_PAYOUT },
  { name: 'Металлинвестбанк', product: 'Комфортный New', openWhen: 'lastDay', openNote: 'Счёт «Комфортный New».', payout: LAST_DAY_PAYOUT },
  { name: 'Русский Стандарт', openWhen: 'lastDay', payout: LAST_DAY_PAYOUT },
  { name: 'ТКБ', product: 'Выгодный', openWhen: 'lastDay', openNote: 'Счёт «Выгодный».', payout: LAST_DAY_PAYOUT },

  // --- Расчётный период = календарный месяц, день открытия в счёт ---
  { name: 'БКС Банк', openWhen: 'firstDay' },
  {
    name: 'ББР Банк',
    openWhen: 'firstDay',
    openNote: 'Для счёта «Биплан Плюс» день открытия не важен.',
    payout: 'По «БиПлан+» надбавку начисляют в 5-й рабочий день.',
    closeNote:
      'Закрытие в офисе или дистанционно по скану подписанного заявления. Проценты начисляют только в рабочий день до 14:00 мск, поэтому иногда выгоднее вывести деньги раньше.',
  },
  { name: 'Инго Банк', openWhen: 'firstDay' },
  { name: 'МТС Банк', product: 'Ежедневный остаток', openWhen: 'firstDay', openNote: 'Счёт на ежедневный остаток.', payout: LAST_DAY_PAYOUT },
  { name: 'Ренессанс Банк', openWhen: 'firstDay', payout: LAST_DAY_PAYOUT },
  { name: 'Реалист', openWhen: 'firstDay', openNote: 'Кроме счёта «Премиальный старт» — он в любой день.' },
  { name: 'РСХБ', product: 'Ежедневный остаток', openWhen: 'firstDay', openNote: 'Счёт на ежедневный остаток.', payout: LAST_DAY_PAYOUT },
  {
    name: 'Синара',
    openWhen: 'firstDay',
    payout: 'В последний день месяца. По счёту «Активный доход» — до 3-го рабочего дня следующего месяца.',
  },
  { name: 'Финам', openWhen: 'firstDay', payout: 'Не позднее 3-го рабочего дня следующего месяца.' },
  { name: 'Хлынов', openWhen: 'firstDay' },
  { name: 'ЦМРБанк', openWhen: 'firstDay', payout: LAST_DAY_PAYOUT },
  { name: 'Кубань Кредит', openWhen: 'firstDay' },

  // --- Расчётный период считается от даты открытия ---
  { name: 'Ак Барс', openWhen: 'anyDay', openNote: 'Расчётный период — 62 дня.' },
  {
    name: 'ДОМ РФ',
    openWhen: 'anyDay',
    openNote: 'Действует месяц открытия и ещё один. Новый счёт лучше открывать в начале месяца.',
    payout: LAST_DAY_PAYOUT,
    closeNote: 'В последний день месяца закрыть нельзя, но можно вывести всё после начисления процентов.',
  },
  {
    name: 'Локо-Банк',
    openWhen: 'anyDay',
    openNote: '2 расчётных периода.',
    payout: 'В дату открытия или в ближайший рабочий день.',
    closeNote: 'Закрывать в дату открытия: открыли 31 декабря — закрывать 28 февраля.',
  },
  { name: 'Металлинвестбанк «Комфортный+»', openWhen: 'anyDay' },
  {
    name: 'МТС Банк «Кешбокс»',
    openWhen: 'anyDay',
    openNote: 'Счёт на минимальный остаток, без промоставки.',
    note: 'Ставка зависит от покупок по карте МТС Деньги.',
  },
  {
    name: 'OZON Банк',
    openWhen: 'anyDay',
    openNote:
      '2 расчётных периода. Лучше открывать в дату начала расчётного периода — она индивидуальна и совпадает с датой выплаты кэшбэка по карте Ozon.',
    payout: 'В расчётную дату, деньги можно выводить сразу.',
    note: 'Пополнять и выводить по уже открытому счёту нужно за день до расчётной даты.',
  },
  { name: 'Примсоцбанк', openWhen: 'anyDay', openNote: '2 расчётных периода.' },
  {
    name: 'ПСБ',
    openWhen: 'anyDay',
    openNote: '2 расчётных периода.',
    payout:
      'По счёту «Акцент на процент» — в последний день месяца. По «Про запас» — в дату открытия, с переносом с выходного.',
    closeNote:
      'Проценты выплачивают в дату открытия по рабочим дням. Если дата выпала на выходной — счёт всё равно можно закрыть со всеми процентами.',
  },
  { name: 'Сбербанк', openWhen: 'anyDay', openNote: '2 расчётных периода.', payout: 'В дату открытия.' },
  {
    name: 'Совкомбанк',
    openWhen: 'anyDay',
    openNote: '3 расчётных периода. Если карта с ПНО — отсчёт идёт с даты оформления карты.',
  },
  { name: 'Т-Банк', openWhen: 'anyDay' },
  { name: 'Тимер', openWhen: 'anyDay', openNote: 'Расчётный период — 31 день.', payout: 'Каждые 31 день от открытия.' },
  { name: 'Финуслуги «Профит»', openWhen: 'anyDay', openNote: 'Расчётный период — 61 день.' },
  { name: 'Реалист «Премиальный старт»', openWhen: 'anyDay', openNote: '2 расчётных периода.' },
  { name: 'Экспобанк', openWhen: 'anyDay', openNote: '1 расчётный период.', payout: LAST_DAY_PAYOUT },
  { name: 'УБРиР', openWhen: 'anyDay', openNote: 'Расчётный период — 60 дней.', payout: LAST_DAY_PAYOUT },
  {
    name: 'WB Кошелёк',
    openWhen: 'anyDay',
    payout: 'По кошельку и карте — ежедневно. По накопительному счёту — в последний день месяца.',
  },
  { name: 'Яндекс', openWhen: 'anyDay', openNote: 'Расчётный период — 62 дня.', payout: 'Ежедневно.' },
];

/**
 * Лого подставляем по имени через тот же реестр, что и везде: держать id
 * руками значило бы ещё один список, который разъедется с `banks.ts`.
 * Совпадений мало (в памятке 44 площадки, лого у нас 11) — у остальных в
 * колонках стоит только название, и это нормально: колонка, где у трёх строк
 * иконка, а у девяти нет, читается хуже, чем ровный текст.
 */
export const BANK_TIMING: BankTiming[] = RAW.map((t) => {
  const { brand, product } = splitName(t.name);
  return {
    ...t,
    product: t.product ?? product,
    // Сначала полное имя, потом бренд без продукта: «МТС Банк «Кешбокс»» —
    // это всё ещё МТС, и лого у него то же.
    bankId: (findBankByName(t.name) ?? findBankByName(brand))?.id,
  };
});

/** «МТС Банк «Кешбокс»» → бренд «МТС Банк» + продукт «Кешбокс». */
function splitName(name: string): { brand: string; product?: string } {
  const m = name.match(/^(.*?)\s*«(.+)»$/);
  return m ? { brand: m[1], product: m[2] } : { brand: name };
}

/** Название для карточки: бренд крупно, продукт второй строкой. */
export function brandOf(t: BankTiming): string {
  return splitName(t.name).brand;
}

export const OPEN_GROUPS: { key: OpenWhen; title: string; hint: string }[] = [
  {
    key: 'lastDay',
    title: 'в последний день месяца',
    hint: 'Отсчёт первого календарного месяца начнётся со следующего дня.',
  },
  {
    key: 'firstDay',
    title: 'с 1-го числа',
    hint: 'Месяц открытия банк считает первым периодом: если открыть счёт в последний день, период пройдёт за один день.',
  },
  {
    key: 'anyDay',
    title: 'в любой день',
    hint: 'Расчётный период считается от даты открытия, а не от календаря.',
  },
];

/** «42 площадки» — склонение для подписей «памятка по N площадкам». */
export function pluralPlatforms(n: number): string {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return 'площадка';
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return 'площадки';
  return 'площадок';
}

export function timingsBy(when: OpenWhen): BankTiming[] {
  return BANK_TIMING.filter((t) => t.openWhen === when);
}

function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-zа-яё0-9+]/gi, '');
}

/**
 * Памятка для площадки пользователя. Сначала по id из реестра (надёжно), потом
 * по имени — вхождением в обе стороны, потому что в памятке банк может быть
 * подписан вместе с продуктом («Реалист «Премиальный старт»»), а у пользователя
 * площадка названа просто банком — и наоборот.
 *
 * Из нескольких совпадений берём САМОЕ ДЛИННОЕ, а не первое: «Реалист» и
 * «Реалист «Премиальный старт»» — разные группы, и площадка, названная вместе с
 * продуктом, по первому совпадению улетела бы в группу голого «Реалиста».
 *
 * Короткие имена в префиксный поиск не пускаем: «Т» совпало бы с «ТКБ».
 */
export function timingForOrg(org: { name: string; logo?: string }): BankTiming | undefined {
  if (org.logo) {
    const byId = BANK_TIMING.find((t) => t.bankId === org.logo);
    if (byId) return byId;
  }
  const n = normalize(org.name);
  if (!n) return undefined;

  const exact = BANK_TIMING.find((t) => normalize(t.name) === n);
  if (exact) return exact;
  if (n.length < 3) return undefined;

  let best: BankTiming | undefined;
  let bestLen = 0;
  for (const t of BANK_TIMING) {
    const m = normalize(t.name);
    if (m.length < 3) continue;
    if (!m.startsWith(n) && !n.startsWith(m)) continue;
    if (m.length > bestLen) {
      best = t;
      bestLen = m.length;
    }
  }
  return best;
}
