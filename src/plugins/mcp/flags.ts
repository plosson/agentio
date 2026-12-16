import { readFileSync } from 'fs';
import { CliError } from '../../utils/errors';
import type { OptionSpec } from '../../plugin-sdk';
import type { JsonSchema } from './types';
import { kebab } from './catalog';

/** Flags every tool command owns; a schema property with one of these names becomes --arg-<name>. */
export const RESERVED_FLAGS = new Set(['profile', 'json', 'input-json', 'raw', 'help', 'version', 'timeout']);

export interface FlagBinding {
  /** Property name sent to the server. */
  property: string;
  flag: string;
  /** Commander's attribute name for the flag. */
  key: string;
  schema: JsonSchema;
  required: boolean;
}

export function camel(flag: string): string {
  return flag.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

function typeOf(schema: JsonSchema): string {
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== 'null') : schema.type;
  if (type) return type;
  if (schema.enum) return typeof schema.enum[0] === 'number' ? 'number' : 'string';
  return 'json';
}

export function bindFlags(schema: JsonSchema): FlagBinding[] {
  const required = new Set(schema.required ?? []);
  const seen = new Set<string>();
  const bindings: FlagBinding[] = [];
  for (const [property, sub] of Object.entries(schema.properties ?? {})) {
    let flag = kebab(property);
    if (RESERVED_FLAGS.has(flag) || flag.startsWith('no-')) flag = 'arg-' + flag;
    while (seen.has(flag)) flag = 'arg-' + flag;
    seen.add(flag);
    bindings.push({ property, flag, key: camel(flag), schema: sub ?? {}, required: required.has(property) });
  }
  return bindings;
}

function describe(binding: FlagBinding): string {
  const s = binding.schema;
  const parts: string[] = [];
  if (s.description) parts.push(String(s.description).split('\n')[0].trim());
  const type = typeOf(s);
  if (s.enum) parts.push('one of: ' + s.enum.map(String).join(', '));
  else if (type === 'array') parts.push('repeatable, or a JSON array');
  else if (type === 'object' || type === 'json') parts.push('JSON or @file');
  if (binding.required) parts.push('required');
  return parts.join(' - ') || binding.property;
}

export function optionSpecs(bindings: FlagBinding[]): OptionSpec[] {
  return bindings.map((binding) => {
    const type = typeOf(binding.schema);
    const syntax = type === 'boolean' ? '--' + binding.flag + ' [bool]' : type === 'array' ? '--' + binding.flag + ' <value...>' : '--' + binding.flag + ' <value>';
    return { flags: syntax, description: describe(binding) };
  });
}

function readJson(raw: string, what: string): unknown {
  const text = raw.startsWith('@') ? readFileSync(raw.slice(1), 'utf8') : raw;
  try {
    return JSON.parse(text);
  } catch {
    throw new CliError('INVALID_PARAMS', 'Invalid JSON for ' + what);
  }
}

function convert(value: unknown, schema: JsonSchema, what: string): unknown {
  const type = typeOf(schema);
  if (type === 'boolean') {
    if (value === true || value === undefined) return true;
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    throw new CliError('INVALID_PARAMS', what + ' must be true or false');
  }
  if (type === 'array') {
    const values = Array.isArray(value) ? value : [value];
    if (values.length === 1 && typeof values[0] === 'string' && /^\s*\[/.test(values[0])) return readJson(values[0], what);
    return values.map((item) => convert(item, schema.items ?? { type: 'string' }, what));
  }
  if (type === 'number' || type === 'integer') {
    const n = Number(value);
    if (!Number.isFinite(n) || (type === 'integer' && !Number.isInteger(n))) throw new CliError('INVALID_PARAMS', what + ' must be ' + (type === 'integer' ? 'an integer' : 'a number'));
    if (schema.enum && !schema.enum.includes(n)) throw new CliError('INVALID_PARAMS', what + ' must be one of ' + schema.enum.join(', '));
    return n;
  }
  if (type === 'object' || type === 'json') return readJson(String(value), what);
  const text = String(value);
  if (schema.enum && !schema.enum.map(String).includes(text)) throw new CliError('INVALID_PARAMS', what + ' must be one of ' + schema.enum.join(', '));
  return text;
}

/** Tool arguments from --input-json (or stdin JSON) merged under the flags. */
export function toolArguments(bindings: FlagBinding[], options: Record<string, unknown>, base?: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = { ...(base ?? {}) };
  if (typeof options.inputJson === 'string') {
    const parsed = readJson(options.inputJson, '--input-json');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new CliError('INVALID_PARAMS', '--input-json must be a JSON object');
    Object.assign(args, parsed);
  }
  for (const binding of bindings) {
    if (options[binding.key] === undefined) continue;
    args[binding.property] = convert(options[binding.key], binding.schema, '--' + binding.flag);
  }
  const missing = bindings.filter((binding) => binding.required && args[binding.property] === undefined);
  if (missing.length > 0) throw new CliError('INVALID_PARAMS', 'Missing required ' + missing.map((b) => '--' + b.flag).join(', '));
  return args;
}
