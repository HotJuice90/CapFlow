import { daysInMonth, parseLocal } from '@/calc/dayCount';
import { interestTax, NDFL_BRACKETS } from '@/calc/ndfl';
import type { AppData } from '@/storage/types';
import { effectiveRate } from './base';
import { dataForYear, type TaxPoint, type TaxYear } from './taxYear';

/** Оценка на начало дня edge. В taxYear остаётся годовая атрибуция налога
 * портфелю. Здесь нет записей о выдаче зарплаты или удержании работодателем. */
export function taxPosition(data: AppData, annual: TaxYear, point: TaxPoint, edge: string, now: Date) {
  const { year, agent, otherIncome } = annual;
  if (!agent) return undefined;
  const { incomeOver24, otherIncome: input } = data.params;
  const current = year === now.getFullYear();
  const atEnd = edge === (year + 1) + '-01-01';
  // Сохранённый итог и ответ про порог не описывают график дохода.
  // В частности, 2,4 млн могут быть лишь подстановкой для прогноза.
  const known = !!input && input.amount > 0 && Number.isFinite(input.amount) &&
    (input.year === year || (input.year === undefined && current)) &&
    incomeOver24 !== false && otherIncome > 0 &&
    !(year < now.getFullYear() && data.taxYearRecords.some(r => r.year === year && r.frozen));
  const rub = effectiveRate(dataForYear(data, year, now), data.settings.defaultCurrency);
  const financial = (point.base + point.platform.income) * rub;
  if (!known) {
    // Явное «нет» ограничивает ставку, но не задаёт точный остаток ступени.
    if (!current || incomeOver24 !== false || financial > NDFL_BRACKETS[0].upTo) return undefined;
    return { rate: NDFL_BRACKETS[0].rate, toPay: point.toPay };
  }
  const date = parseLocal(edge);
  const months = atEnd ? 12 : date.getMonth() + (date.getDate() - 1) / daysInMonth(date);
  const other = otherIncome * (months / 12);
  const baseRub = other + financial;
  // Показываем ставку достигнутой базы. Ровно на пороге повышенной
  // ставкой ещё не обложена ни одна копейка.
  const index = NDFL_BRACKETS.findIndex(b => baseRub <= b.upTo + 1e-7);
  const { rate, upTo } = NDFL_BRACKETS[index];
  const next = NDFL_BRACKETS[index + 1];
  const tax = interestTax(financial, 0, other) / rub;
  return {
    rate, baseRub, other, nextRate: next?.rate,
    leftRub: next ? Math.max(0, upTo - baseRub) : undefined,
    toPay: atEnd ? point.toPay : Math.max(0, tax - point.platform.tax - point.withheld),
  };
}
