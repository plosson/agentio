import { CliError } from './errors';

/** Check a value guaranteed by an earlier validation or an external contract. */
export function required<T>(value: T, field = 'value'): NonNullable<T> {
  if (value == null) throw new CliError('UNKNOWN_ERROR', `Missing required ${field}`);
  return value;
}
