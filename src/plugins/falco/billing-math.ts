import { CliError } from '../../utils/errors';

/**
 * The arithmetic the Falco desktop app does before it saves a sales document:
 * line amounts, VAT summary, totals, the Belgian structured payment reference
 * and the due date. The billing host stores what it is sent, so these must
 * match the app to the cent.
 *
 * Amounts are fixed-point BigInts with 8 decimals: unit prices and quantities
 * carry 4, so their product is exact, and rounding is half-up away from zero,
 * as decimal.js does in the app.
 */

const DECIMALS = 8;
const ONE = 10n ** BigInt(DECIMALS);

export type Fixed = bigint;

export function parseFixed(input: string | number, what: string): Fixed {
  const text = String(input).trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match || (match[3] ?? '').length > DECIMALS) {
    throw new CliError('INVALID_PARAMS', `${what} must be a number such as 12.50, not "${input}"`);
  }
  const [, sign, whole, fraction = ''] = match;
  const value = BigInt(whole) * ONE + BigInt(fraction.padEnd(DECIMALS, '0') || '0');
  return sign ? -value : value;
}

/** Round to `places` decimals, half-up away from zero. */
export function round(value: Fixed, places: number): Fixed {
  const step = 10n ** BigInt(DECIMALS - places);
  const quotient = value / step;
  const remainder = value % step;
  const away = (remainder < 0n ? -remainder : remainder) * 2n >= step;
  return (away ? quotient + (value < 0n ? -1n : 1n) : quotient) * step;
}

/** Exact while the two factors carry 8 decimals between them. */
export function mul(a: Fixed, b: Fixed): Fixed {
  return (a * b) / ONE;
}

/** a / b rounded to `places` decimals. */
export function div(a: Fixed, b: Fixed, places: number): Fixed {
  if (b === 0n) throw new CliError('INVALID_PARAMS', 'Division by zero');
  const numerator = a * 10n ** BigInt(places);
  let quotient = numerator / b;
  const remainder = numerator % b;
  const absRemainder = remainder < 0n ? -remainder : remainder;
  const absDivisor = b < 0n ? -b : b;
  if (absRemainder * 2n >= absDivisor) quotient += (numerator < 0n) !== (b < 0n) ? -1n : 1n;
  return quotient * 10n ** BigInt(DECIMALS - places);
}

/** The value with exactly `places` decimals, as the billing host takes it. */
export function format(value: Fixed, places: number): string {
  const rounded = round(value, places);
  const negative = rounded < 0n;
  const abs = negative ? -rounded : rounded;
  const whole = abs / ONE;
  const fraction = (abs % ONE).toString().padStart(DECIMALS, '0').slice(0, places);
  return `${negative ? '-' : ''}${whole}${places > 0 ? `.${fraction}` : ''}`;
}

// --- Lines and totals -------------------------------------------------------

export interface LineInput {
  /** The line's text; the app shows it in the article column. */
  label: string;
  /** Longer text under the label. */
  details?: string;
  quantity: Fixed;
  /** Excluding VAT, or including it when the document is VAT-included. */
  unitPrice: Fixed;
  /** A percentage: 21 for 21 %. */
  vatPercent: Fixed;
  /** A percentage off the line. */
  discountPercent?: Fixed;
  unit?: string;
}

export interface ComputedLine {
  input: LineInput;
  vatRate: Fixed;
  discountAmount: Fixed | null;
  unitPriceWithoutVat: Fixed;
  unitPriceWithVat: Fixed;
  amountWithoutVat: Fixed;
  amountWithVat: Fixed;
}

export interface VatEntry {
  vatRate: Fixed;
  base: Fixed;
  tax: Fixed;
}

export interface ComputedDocument {
  lines: ComputedLine[];
  vatEntries: VatEntry[];
  totalWithoutVat: Fixed;
  totalTax: Fixed;
  totalWithVat: Fixed;
}

export function computeDocument(inputs: LineInput[], vatIncluded: boolean): ComputedDocument {
  if (inputs.length === 0) throw new CliError('INVALID_PARAMS', 'A document needs at least one line');

  const lines = inputs.map((input, index) => computeLine(input, vatIncluded, index + 1));
  // `amount` is the line total as entered: with VAT when VAT-included, without otherwise.
  const amounts = lines.map((line) => (vatIncluded ? line.amountWithVat : line.amountWithoutVat));

  // One VAT entry per rate, in first-seen order, computed on the summed line amounts.
  const byRate = new Map<Fixed, Fixed>();
  lines.forEach((line, i) => {
    byRate.set(line.vatRate, (byRate.get(line.vatRate) ?? 0n) + amounts[i]);
  });
  const vatEntries: VatEntry[] = [...byRate].map(([vatRate, sum]) => {
    const total = vatIncluded ? sum : round(mul(sum, ONE + vatRate), 2);
    const base = vatIncluded ? div(sum, ONE + vatRate, 2) : sum;
    return { vatRate, base, tax: round(total - base, 2) };
  });

  // VAT-included lines are each rounded to the cent, so their bases may not add
  // up to the entry's base; the app moves the difference onto the largest line.
  if (vatIncluded) for (const entry of vatEntries) absorbRounding(lines, entry);

  const total = amounts.reduce((sum, amount) => sum + amount, 0n);
  const totalTax = vatEntries.reduce((sum, entry) => sum + entry.tax, 0n);
  return {
    lines,
    vatEntries,
    totalTax,
    totalWithoutVat: vatIncluded ? round(total - totalTax, 2) : round(total, 2),
    totalWithVat: vatIncluded ? round(total, 2) : round(total + totalTax, 2),
  };
}

function computeLine(input: LineInput, vatIncluded: boolean, number: number): ComputedLine {
  const price = round(input.unitPrice, 4);
  const quantity = round(input.quantity, 4);
  const vatPercent = round(input.vatPercent, 2);
  if (quantity === 0n) throw new CliError('INVALID_PARAMS', `Line ${number}: the quantity cannot be 0`);
  if (vatPercent < 0n || vatPercent > 100n * ONE) {
    throw new CliError('INVALID_PARAMS', `Line ${number}: the VAT rate must be between 0 and 100 %`);
  }
  const vatRate = round(div(vatPercent, 100n * ONE, 4), 4);

  let gross = mul(price, quantity);
  let discountAmount: Fixed | null = null;
  if (input.discountPercent !== undefined && input.discountPercent !== 0n) {
    const discount = round(input.discountPercent, 2);
    if (discount < 0n || discount > 100n * ONE) {
      throw new CliError('INVALID_PARAMS', `Line ${number}: the discount must be between 0 and 100 %`);
    }
    const off = mul(gross, div(discount, 100n * ONE, 8));
    discountAmount = round(off, 2);
    gross -= off;
  }
  const amount = round(gross, 2);

  return vatIncluded
    ? {
        input,
        vatRate,
        discountAmount,
        unitPriceWithoutVat: div(price, ONE + vatRate, 4),
        unitPriceWithVat: price,
        amountWithoutVat: div(amount, ONE + vatRate, 2),
        amountWithVat: amount,
      }
    : {
        input,
        vatRate,
        discountAmount,
        unitPriceWithoutVat: price,
        unitPriceWithVat: round(mul(price, ONE + vatRate), 4),
        amountWithoutVat: amount,
        amountWithVat: round(mul(amount, ONE + vatRate), 2),
      };
}

function absorbRounding(lines: ComputedLine[], entry: VatEntry): void {
  const sameRate = lines.filter((line) => line.vatRate === entry.vatRate);
  const sum = sameRate.reduce((total, line) => total + line.amountWithoutVat, 0n);
  const difference = round(entry.base - sum, 2);
  if (difference === 0n) return;

  const abs = (x: Fixed) => (x < 0n ? -x : x);
  // The app sorts by absolute amount, largest first; the sort is stable, so the first such line wins.
  const largest = sameRate.reduce((best, line) => (abs(line.amountWithoutVat) > abs(best.amountWithoutVat) ? line : best));
  largest.amountWithoutVat += difference;
  let undiscounted = largest.amountWithoutVat;
  const discount = largest.input.discountPercent;
  if (discount !== undefined && discount !== 0n) {
    undiscounted = div(undiscounted, ONE - div(round(discount, 2), 100n * ONE, 8), 8);
  }
  largest.unitPriceWithoutVat = div(undiscounted, round(largest.input.quantity, 4), 4);
}

// --- Structured payment reference ------------------------------------------

/**
 * The Belgian structured reference (+++ddd/dddd/ddddd+++) the app derives from
 * the document number: a type digit (1 invoice, 2 credit note), the number on
 * nine digits, and a mod-97 check where 0 counts as 97.
 */
export function structuredReference(kind: 'invoice' | 'credit-note', documentNumber: number): string {
  if (!Number.isSafeInteger(documentNumber) || documentNumber < 0 || documentNumber > 999_999_999) {
    throw new CliError('INVALID_PARAMS', `Document number ${documentNumber} does not fit a structured reference`);
  }
  const digits = (kind === 'invoice' ? '1' : '2') + String(documentNumber).padStart(9, '0');
  const check = Number(BigInt(digits) % 97n) || 97;
  const all = digits + String(check).padStart(2, '0');
  return `+++${all.slice(0, 3)}/${all.slice(3, 7)}/${all.slice(7)}+++`;
}

// --- Due dates --------------------------------------------------------------

/**
 * A due-date format as Falco stores it: a count, a unit (J or D for days, M
 * for months) and an optional end-of-month rule — F adds then moves to the end
 * of the month, f moves to the end of the month then adds. "30J", "1M", "30JF".
 */
export interface DueDateFormat {
  count: number;
  unit: 'J' | 'M';
  endOfMonth: '' | 'F' | 'f';
}

export function parseDueDateFormat(text: string): DueDateFormat | null {
  const match = /^(\d{1,3})([DJM]?)([EF]?)$/i.exec(text.trim());
  if (!match) return null;
  const unit = (match[2].toUpperCase() || 'J') === 'M' ? 'M' : 'J';
  const rule = match[3] === 'E' ? 'F' : match[3] === 'e' ? 'f' : match[3];
  return { count: Number(match[1]), unit, endOfMonth: (rule ?? '') as DueDateFormat['endOfMonth'] };
}

/** Dates are calendar days in UTC, so no time zone can shift them. */
export function computeDueDate(from: Date, format: DueDateFormat): Date {
  const endOfMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
  const add = (d: Date) => {
    if (format.unit === 'J') return new Date(d.getTime() + format.count * 86_400_000);
    // Adding months clamps to the last day, as date libraries do: 31 Jan + 1M is 28/29 Feb.
    const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + format.count, 1));
    const lastDay = endOfMonth(target).getUTCDate();
    return new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth(), Math.min(d.getUTCDate(), lastDay)));
  };
  if (format.endOfMonth === 'f') return add(endOfMonth(from));
  if (format.endOfMonth === 'F') return endOfMonth(add(from));
  return add(from);
}
