import { isVaultUnlocked } from '../vault/vault';
import { loadPasskeys } from '../vault/passkey-store';
import { pageOwner } from './passkeys';
import { daemonLog } from './http';

export type BootPageOutcome = 'sent' | 'unlocked' | 'no-target' | 'failed';

/**
 * After a restart, pages the owner once if the vault is still locked and a
 * pager target is stored. Never throws: a failure is logged and reported.
 * Only the outcome is logged, never the pager URL or the error text.
 */
export async function pageIfLocked(): Promise<BootPageOutcome> {
  let outcome: BootPageOutcome;
  try {
    if (isVaultUnlocked()) {
      outcome = 'unlocked';
    } else {
      const { notify } = await loadPasskeys();
      if (!notify) {
        outcome = 'no-target';
      } else {
        await pageOwner(notify, 'agentio hub restarted', 'Tap to unlock the vault.');
        outcome = 'sent';
      }
    }
  } catch {
    outcome = 'failed';
  }
  daemonLog('boot-page', { outcome });
  return outcome;
}
