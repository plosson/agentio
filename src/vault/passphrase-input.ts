import { CliError } from '../utils/errors';
import { readStdin } from '../utils/stdin';

/**
 * A stolen vault file is guessed offline, and a hub still lets through ten wrong
 * passphrases a minute; length is what holds up against both.
 */
export const MIN_PASSPHRASE_LEN = 16;
/** Fewer different characters than this is a pattern (`abab…`, `1234512345…`), not a passphrase. */
const MIN_DISTINCT_CHARS = 6;

export interface PassphraseOptions {
  passphrase?: string;
  passphraseStdin?: boolean;
}

/** Checks a passphrase someone is choosing; an existing vault's passphrase is never judged. */
export function validatePassphrase(passphrase: string): void {
  // Characters, not UTF-16 units, and not the spaces around it.
  const chars = Array.from(passphrase.trim());
  if (chars.length < MIN_PASSPHRASE_LEN || new Set(chars).size < MIN_DISTINCT_CHARS) {
    throw new CliError(
      'INVALID_PARAMS',
      `Passphrase must be at least ${MIN_PASSPHRASE_LEN} characters, with at least ${MIN_DISTINCT_CHARS} different ones`,
      'Four random words, such as "tidy otter maple crane", are long enough and easy to type'
    );
  }
}

/**
 * Resolution order: --passphrase-stdin, --passphrase, AGENTIO_PASSPHRASE, then
 * the caller's interactive prompt. Off a TTY the prompt would hang forever, so
 * that case errors instead.
 */
export async function resolvePassphrase(
  options: PassphraseOptions,
  promptFor: () => Promise<string>
): Promise<string> {
  if (options.passphrase && options.passphraseStdin) {
    throw new CliError('INVALID_PARAMS', '--passphrase and --passphrase-stdin are mutually exclusive');
  }

  if (options.passphraseStdin) {
    const piped = await readStdin();
    if (!piped) {
      throw new CliError(
        'INVALID_PARAMS',
        'No passphrase received on stdin',
        'Pipe it in, e.g. printf %s "$PW" | agentio vault set <path> --passphrase-stdin',
      );
    }
    return piped;
  }

  if (options.passphrase) return options.passphrase;
  if (process.env.AGENTIO_PASSPHRASE) return process.env.AGENTIO_PASSPHRASE;

  if (!process.stdin.isTTY) {
    throw new CliError(
      'INVALID_PARAMS',
      'A passphrase is required and no terminal is available to prompt',
      'Use --passphrase-stdin, --passphrase <value>, or set AGENTIO_PASSPHRASE',
    );
  }

  return promptFor();
}
