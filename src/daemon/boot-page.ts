import { isVaultUnlocked } from '../vault/vault';
import { loadPasskeys } from '../vault/passkey-store';
import { pageOwner } from './passkeys';
import { daemonLog } from './http';
import { CliError } from '../utils/errors';

/** Where a failed boot page broke: reading the store, the pager answering an error, or no answer at all. */
export type BootPageFailure = 'store' | 'pager' | 'network';

export type BootPageOutcome = 'sent' | 'unlocked' | 'no-target' | 'failed';

/**
 * After a restart, pages the owner once if the vault is still locked and a
 * pager target is stored. Never throws: a failure is logged and reported.
 * Only the outcome, the failure's place and its error code are logged, never the pager URL or the error text.
 */
export async function pageIfLocked(): Promise<BootPageOutcome> {
  let outcome: BootPageOutcome;
  let reason: BootPageFailure | undefined;
  let code: string | undefined;
  let stage: Exclude<BootPageFailure, 'network'> = 'store';
  try {
    if (isVaultUnlocked()) {
      outcome = 'unlocked';
    } else {
      const { notify } = await loadPasskeys();
      if (!notify) {
        outcome = 'no-target';
      } else {
        stage = 'pager';
        await pageOwner(notify, 'agentio hub restarted', 'Tap to unlock the vault.');
        outcome = 'sent';
      }
    }
  } catch (err) {
    outcome = 'failed';
    code = err instanceof CliError ? err.code : undefined;
    // PagerioClient reports an unreachable pager as NETWORK_ERROR and every answer it got as another code.
    // An error with no code at the pager stage is not an answer: PagerioClient could not even parse the stored URL, so the stored target is bad.
    reason = stage === 'pager' ? (code === 'NETWORK_ERROR' ? 'network' : code === undefined ? 'store' : 'pager') : stage;
  }
  daemonLog('boot-page', { outcome, reason, code });
  return outcome;
}
