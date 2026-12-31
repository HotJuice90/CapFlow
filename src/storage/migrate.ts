import { validateLinks } from '@/state/cash';
import { validCalendar } from '@/rates/meetingCalendar';
import { validReceipts } from '@/domain/iisRefund';
import { validIis } from '@/domain/iis';
import { type AppData, DEFAULT_RATES, emptyAppData, SCHEMA_VERSION } from './types';
import { KEY_RATE_HISTORY } from '@/domain/keyRateHistory';
import { currentKeyRate, mergeKeyRateHistory, taxFreeLimitForYear } from '@/rates/keyRate';
import { DEPOSIT_TAX_EXEMPT_YEARS } from '@/calc/tax';
import { classifyLegacyWithdrawals } from '@/calc/engine';

/** Экспортирована ради тестов: это единственное место, где старые сохранения
 *  приводятся к текущей форме, и ломаться ей нельзя — цена ошибки тут данные. */
export function migrate(data: AppData): AppData {
  // бэкафилл полей, появившихся позже (для уже установленных копий)
  const next: AppData = { ...data };
  // Старые файлы без ИИС оставляем как есть. Повреждённую запись сохранит механизм восстановления.
  if (next.iis !== undefined && !validIis(next.iis)) throw new Error('Повреждены данные ИИС-3');
  // Объекты-контейнеры добираем от дефолтов ПЕРВЫМ делом: дальше по коду к ним
  // идут обращения вида `next.settings.abbreviateMillions`, и отсутствие любого
  // из них роняло бы всю загрузку (а раньше — и данные, см. RESCUE_KEY).
  const base = emptyAppData();
  next.settings = { ...base.settings, ...(data.settings ?? {}) };
  next.params = { ...base.params, ...(data.params ?? {}) };
  next.organizations = data.organizations ?? [];
  next.instruments = data.instruments ?? [];
  next.assets = data.assets ?? [];
  next.snapshots = data.snapshots ?? [];
  // мерж с дефолтами — добавляет валюты, появившиеся позже (напр. CNY)
  next.rates = { ...DEFAULT_RATES, ...data.rates };
  if (!next.ratesHistory) next.ratesHistory = [];
  if (!next.manualRates) next.manualRates = {};
  if (!next.taxYearRecords) next.taxYearRecords = [];
  // Записи за годы, когда проценты по вкладам не облагались, могли быть
  // зафиксированы старым кодом с налогом «доплатить самому». Доходы в них
  // трогать нельзя (запись замораживается один раз), а вот налог — неверный
  // по закону, а не устаревший по данным, поэтому правим точечно.
  next.taxYearRecords = next.taxYearRecords.map((r) =>
    DEPOSIT_TAX_EXEMPT_YEARS.has(r.year) && r.taxToPaySelf > 0
      ? { ...r, taxToPaySelf: 0, taxDue: r.taxWithheld }
      : r,
  );
  if (!next.goals) next.goals = [];
  if (!next.freeCapitalEntries) next.freeCapitalEntries = [];
  if (!validReceipts(next.freeCapitalEntries)) throw new Error('Проверьте операции возврата НДФЛ по ИИС-3');

  // Выплаты процентов по накопительным счетам раньше просто копились рядом с
  // телом и ничего не приносили. Теперь по умолчанию они причисляются к телу,
  // как это и делает банк. Чтобы появление правила не пересчитало задним
  // числом всю прошлую историю, уже заведённым активам ставим точку отсчёта —
  // сегодня. У активов, заведённых после обновления, поля нет, и правило у них
  // работает с открытия.
  const today = new Date();
  const payoutsSince = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  next.assets = next.assets.map((a) => (a.payoutsSince ? a : { ...a, payoutsSince }));

  // Снятия раньше были без типа и всегда считались уменьшением тела — а
  // проценты по НС часто выводят обычным снятием, и тело на главной «худело».
  // Размечаем старые записи один раз (после этого у всех есть kind, и функция
  // возвращает актив как есть). Ошибка в разметке не должна ронять загрузку
  // данных — такой актив просто остаётся как был.
  next.assets = next.assets.map((a) => {
    const inst = next.instruments.find((i) => i.id === a.instrumentId);
    if (!inst) return a;
    try {
      return classifyLegacyWithdrawals(a, inst);
    } catch {
      return a;
    }
  });

  // Сколько вернулось при закрытии, раньше не запоминали: число пересчитывалось и
  // после правки формул расходилось с кошельком. Берём факт из записи кошелька,
  // которую приложение сделало при закрытии, — если она находится однозначно.
  next.assets = next.assets.map((a) => {
    if (a.status === 'active' || a.closedPayout !== undefined || !a.closedDate) return a;
    const nameOf = (x: typeof a) => x.title || next.instruments.find((i) => i.id === x.instrumentId)?.name;
    const name = nameOf(a);
    const twins = next.assets.filter((x) => x.closedDate === a.closedDate && x.currency === a.currency && nameOf(x) === name);
    const hits = next.freeCapitalEntries.filter((e) =>
      e.date === a.closedDate && e.currency === a.currency && e.amount > 0 && e.comment === `Закрытие: ${name}`);
    return twins.length === 1 && hits.length === 1 ? { ...a, closedPayout: hits[0].amount } : a;
  });

  // Смена фирменного цвета банка в реестре (src/domain/banks.ts) НЕ доходит до
  // уже заведённых площадок: цвет копируется в организацию в момент создания
  // (`color: bank.color`) и дальше живёт в данных. Поэтому переносим точечно —
  // только ровно то старое значение, которое заменили в реестре.
  //
  // Сплошным «выровнять все по реестру» делать нельзя: цвет площадки
  // редактируется вручную (ColorField в app/catalog/organization.tsx), и такая
  // миграция затёрла бы осознанный выбор пользователя.
  const REBRANDED: { logo: string; from: string; to: string }[] = [
    { logo: 'tbank', from: '#1D1D1B', to: '#FFDD2D' },
  ];
  if (next.organizations?.length) {
    next.organizations = next.organizations.map((o) => {
      const hit = REBRANDED.find((r) => r.logo === o.logo && o.color?.toUpperCase() === r.from);
      return hit ? { ...o, color: hit.to } : o;
    });
  }
  // Самовосстанавливающийся мердж, не только «если пусто» — если сохранённая
  // история где-то обрезалась (напр. неудачный live-фетч), старый бэйзлайн
  // с 2013 года всё равно домердживается на каждой загрузке, не только один раз.
  next.keyRateHistory = mergeKeyRateHistory(KEY_RATE_HISTORY, next.keyRateHistory ?? []);
  // Справочный кеш необязателен. Некорректный кеш не мешает восстановить портфель.
  if (next.meetingCalendar !== undefined && !validCalendar(next.meetingCalendar)) delete next.meetingCalendar;
  if (next.keyRateUpdatedAt === undefined) next.keyRateUpdatedAt = null;
  // Ключевая ставка в расчётах — производная от истории, а не отдельно
  // хранимое число: руками её нигде не редактируют (на экране ставки есть
  // только кнопка «Обновить»), а история домердживается на каждой загрузке.
  // Пока синхронизации не было, приложение знало актуальные 14,25 и считало
  // премию к ключевой по дефолтным 16.
  next.params = { ...next.params, keyRate: currentKeyRate(next.keyRateHistory) };
  // Необлагаемый лимит (по 2026 год: дальше его даёт taxFreeLimitOf) — тоже производная от истории ставок
  // (1 млн × максимум года). Закрытые годы фиксируются отдельно в
  // taxYearRecords и задним числом не меняются. Флаг `taxFreeLimitManual`
  // ставится, только когда человек вписал своё число на экране налогов.
  if (!next.params.taxFreeLimitManual) {
    next.params = {
      ...next.params,
      taxFreeLimit: taxFreeLimitForYear(next.keyRateHistory, Math.min(new Date().getFullYear(), 2026)),
    };
  }
  if (!(next.schemaVersion >= SCHEMA_VERSION)) next.schemaVersion = SCHEMA_VERSION;
  validateLinks(next);
  return next;
}
