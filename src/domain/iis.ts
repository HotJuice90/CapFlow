export interface IisMovement {
  walletId?: string;
  date: string;
  amount: number; // ₽, снятия со знаком минус
}

export interface RefundInputs {
  income?: number;
  used?: number;
}

export interface IisAccount {
  organizationId?: string;
  deductions?: Record<string, RefundInputs>;
  name: string;
  opened: string;
  movements: IisMovement[];
  valuations: IisMovement[]; // по одной оценке на дату, по возрастанию
}

export function localDay(d = new Date()): string {
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}

export function validDay(day: unknown): day is string {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const d = new Date(day);
  return Number.isFinite(d.getTime()) && d.toISOString().startsWith(day);
}

export function validIis(value: unknown): value is IisAccount {
  if (!value || typeof value !== 'object') return false;
  const a = value as IisAccount;
  if (a.organizationId !== undefined && typeof a.organizationId !== 'string') return false;
  const validEntry = (e: IisMovement) => e && validDay(e.date) && e.date >= a.opened &&
    Number.isFinite(e.amount) && Math.abs(e.amount) <= Number.MAX_SAFE_INTEGER / 100;
  if (a.deductions !== undefined) {
    if (!a.deductions || typeof a.deductions !== 'object' || Array.isArray(a.deductions)) return false;
    for (const [year, row] of Object.entries(a.deductions)) {
      if (!/^\d{4}$/.test(year) || Number(year) < 2024 || !row || typeof row !== 'object' || Array.isArray(row) ||
          (row.income !== undefined && (!Number.isFinite(row.income) || row.income < 0 || row.income > Number.MAX_SAFE_INTEGER / 100)) ||
          (row.used !== undefined && (!Number.isFinite(row.used) || row.used < 0 || row.used > 400_000))) return false;
    }
  }
  return typeof a.name === 'string' && !!a.name.trim() && validDay(a.opened) && a.opened >= '2024-01-01' &&
    Array.isArray(a.movements) && a.movements.every(e => validEntry(e) && e.amount !== 0 &&
      (e.walletId === undefined || (typeof e.walletId === 'string' && e.walletId.startsWith('iis-in-') && e.amount > 0))) &&
    Array.isArray(a.valuations) && a.valuations.length > 0 &&
    a.valuations.every((e, i) => validEntry(e) && e.walletId === undefined && e.amount >= 0 && (!i || e.date > a.valuations[i - 1].date));
}

export function iisResult(a: IisAccount, year: number) {
  const openingYear = Number(a.opened.slice(0, 4));
  const years = Math.min(10, Math.max(5, openingYear - 2021));
  const end = new Date(a.opened);
  end.setUTCFullYear(openingYear + years);
  if (end.getUTCMonth() !== new Date(a.opened).getUTCMonth()) end.setUTCDate(0);
  let paid = 0, withdrawn = 0, annual = 0;
  for (const { date, amount } of a.movements) {
    if (amount < 0) withdrawn -= amount;
    else {
      paid += amount;
      if (Number(date.slice(0, 4)) === year) annual += amount;
    }
  }
  const value = a.valuations[a.valuations.length - 1].amount;
  const profit = Math.round((value + withdrawn - paid) * 100) / 100;
  const stale = a.movements.some(m => m.date > a.valuations[a.valuations.length - 1].date);
  return { stale, value, paid, withdrawn, profit, percent: paid ? profit / paid * 100 : null,
    annual, base: Math.min(annual, 400_000), minimumDate: end.toISOString().slice(0, 10) };
}
