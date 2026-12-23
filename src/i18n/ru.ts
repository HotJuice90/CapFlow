/** Русские строки. Вынесены в словарь, чтобы добавить языки без переписывания UI. */
export const ru = {
  tabs: {
    home: 'Главная',
    calendar: 'Календарь',
    converter: 'Конвертер',
    analytics: 'Аналитика',
    settings: 'Настройки',
  },
  home: {
    title: 'Главная',
    incomeToday: 'Доход в день',
    workingCapital: 'Работающий капитал',
    incomeMonth: 'Доход за месяц',
    assets: 'Активы',
    emptyTitle: 'Пока нет активов',
    emptyHint: 'Добавьте первый вклад или накопительный счёт, и CapFlow начнёт считать доход.',
    addAsset: 'Добавить актив',
  },
  asset: {
    incomePerDay: 'Доход в день',
    rate: 'Ставка',
    amount: 'Сумма',
    remaining: 'Осталось',
    payout: 'Выплата',
    financialResult: 'Прогноз на месяц',
    accrued: 'Доход за месяц',
    tax: 'Налог',
    net: 'Чистыми',
    finalAmount: 'Итоговая сумма',
    endDate: 'Дата окончания',
    termProgress: 'Прогресс срока',
    earnedSoFar: 'Уже заработано',
    remainingToEarn: 'Осталось заработать',
    toKeyRate: 'к КС',
    forecast: 'Если ничего не менять',
    forecastMonth: 'Доход за следующий месяц',
    forecastYear: 'Доход за следующий год',
  },
  settings: {
    title: 'Настройки',
    data: 'Данные',
    calculations: 'Расчёты',
    app: 'Приложение',
    keyRate: 'Ключевая ставка ЦБ',
    taxRate: 'Ставка налога',
    taxFreeLimit: 'Необлагаемый лимит',
    defaultCurrency: 'Валюта по умолчанию',
    deleteDemo: 'Удалить тестовые данные?',
    deleteDemoHint: 'Удалится только тестовый портфель, ваши записи останутся.',
    demoBadge: 'Демо-данные',
    reseedDemo: 'Вернуть тестовые данные',
  },
  common: {
    days: 'дней',
    cancel: 'Отмена',
    delete: 'Удалить',
    soon: 'Скоро',
    // Суффиксы ВПЛОТНУЮ к числу: «+524 ₽/день». Предлог «в день» у числа
    // читался как фраза, а в шильдике это единица измерения. Подписи без числа
    // («Доход в день») — свои константы, их это не касается.
    perDay: '/день',
    perMonth: '/мес',
    perYear: '/год',
  },
} as const;

export type Dict = typeof ru;
