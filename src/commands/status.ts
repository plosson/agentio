import type { Command } from 'commander';
import { listProfileRefs as listConfiguredProfiles, CONFIG_DIR } from '../config/config-manager';
import { getCredentials } from '../auth/token-store';
import { getFreshCredentials } from '../auth/refresh';
import { CliError, profileNotFoundError, type ErrorCode } from '../utils/errors';
import type { ServiceClient, ValidationResult } from '../types/service';
import type { ServiceName } from '../types/config';
import { addExamples } from '../utils/command-tree';
import { descriptionSuffix } from '../utils/profile-commands';
import { addJsonOption, writeJson } from '../utils/output';
import { hub, isRemoteMode, remoteCanManageProfiles, remoteProfiles } from '../auth/remote';
import { findServicePlugin, findSessionPlugin } from '../plugins/registry';
import { daemonCall } from '../daemon/client';
import type { SessionStatus } from '../plugins/types';
import { createRunContext } from '../plugins/host-context';
import { isDeclarativePlugin } from '../plugins/types';

/**
 * Creates a ServiceClient for the given service and credentials. Refresh is
 * not this function's job; callers pass credentials from getFreshCredentials.
 */
function createServiceClient(service: ServiceName, credentials: unknown): ServiceClient {
  const plugin = findServicePlugin(service);
  const pluginClient = plugin && !isDeclarativePlugin(plugin) ? plugin.profile?.createClient : undefined;
  if (!pluginClient) throw new Error(`${service} profile plugin is not registered`);
  return pluginClient(credentials as Record<string, unknown>);
}

async function validateProfileCredentials(service: ServiceName, profile: string, credentials: unknown): Promise<ValidationResult> {
  const plugin = findServicePlugin(service);
  if (plugin && isDeclarativePlugin(plugin) && plugin.profile) {
    return plugin.profile.validate(createRunContext(credentials as object, profile));
  }
  return createServiceClient(service, credentials).validate();
}

export interface ProfileStatus {
  service: ServiceName;
  profile: string;
  readOnly?: boolean;
  description?: string;
  status: 'ok' | 'invalid' | 'no-creds' | 'skipped';
  info?: string;
  error?: string;
}

/** The reported shape: `profile` is the wire field name in `status --json`. */
type ProfileRef = Pick<ProfileStatus, 'service' | 'profile' | 'readOnly' | 'description'>;

async function listProfileRefs(): Promise<ProfileRef[]> {
  return (await listConfiguredProfiles()).map(({ service, name, readOnly, description }) => ({ service, profile: name, readOnly, description }));
}

/**
 * Tests one profile. Stale tokens are refreshed first. A failed validation
 * gets one forced refresh and a retry, since a token can be rejected before
 * its recorded expiry; not when the client already diagnosed the refresh
 * token itself, where a second exchange can only fail the same way.
 */
/** Whether anything is stored for the profile: the hub says so in its listing, so no fetch is needed there. */
async function hasStoredCredentials(ref: ProfileRef): Promise<boolean> {
  if (isRemoteMode()) {
    return (await remoteProfiles()).some((p) => p.service === ref.service && p.name === ref.profile && p.hasCredentials);
  }
  return (await getCredentials(ref.service, ref.profile)) !== null;
}

/**
 * Codes that say the run itself cannot continue rather than that one profile
 * is unhealthy: the hub rejected the token, the network is down, the vault is
 * locked or missing. Anything else is the profile's own problem and belongs in
 * its row, so a single expired credential cannot hide the other twenty.
 */
const SESSION_FAILURES = new Set<ErrorCode>([
  'AUTH_FAILED', 'NETWORK_ERROR', 'CONFIG_ERROR', 'RATE_LIMITED',
  'VAULT_LOCKED', 'VAULT_NOT_CONFIGURED', 'VAULT_CORRUPT',
]);

/** How a per-profile failure reads in its row. */
function failureText(err: unknown): string {
  if (err instanceof CliError) {
    return err.code === 'TOKEN_EXPIRED' ? 'refresh token rejected, re-authenticate' : err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Where a session profile's state comes from: the daemon that holds it. The
 * admin UI runs inside that daemon and passes its own state instead of
 * calling itself.
 */
export type SessionStatusSource = (service: ServiceName, profile: string) => Promise<SessionStatus>;

const sessionStatusFromDaemon: SessionStatusSource = (service, profile) =>
  daemonCall(`/v1/sessions/${encodeURIComponent(service)}/${encodeURIComponent(profile)}`);

/** A session profile is healthy when its connection is open; a daemon that cannot say is this row's problem only. */
async function checkSession(ref: ProfileRef, source: SessionStatusSource): Promise<ProfileStatus> {
  try {
    const session = await source(ref.service, ref.profile);
    if (session.state === 'open') return { ...ref, status: 'ok', ...(session.account ? { info: session.account } : {}) };
    return { ...ref, status: 'invalid', error: `session ${session.state}${session.detail ? `: ${session.detail}` : ''}` };
  } catch (err) {
    return { ...ref, status: 'invalid', error: failureText(err) };
  }
}

async function checkProfile(ref: ProfileRef, shouldTest: boolean, sessionSource = sessionStatusFromDaemon): Promise<ProfileStatus> {
  if (!(await hasStoredCredentials(ref))) {
    return { ...ref, status: 'no-creds' };
  }

  if (!shouldTest) {
    return { ...ref, status: 'skipped' };
  }

  if (findSessionPlugin(ref.service)) return checkSession(ref, sessionSource);

  if (!findServicePlugin(ref.service)?.profile) {
    return { ...ref, status: 'invalid', error: 'plugin is not installed in this agentio build' };
  }

  let result: ValidationResult;
  try {
    const { credentials } = await getFreshCredentials(ref.service, ref.profile);
    result = await validateProfileCredentials(ref.service, ref.profile, credentials);
    // A forced refresh cannot happen remotely: the hub keeps the refresh material.
    if (!result.valid && !isRemoteMode() && !result.error?.includes('re-authenticate')) {
      const forced = await getFreshCredentials(ref.service, ref.profile, { force: true });
      if (forced.refreshed) result = await validateProfileCredentials(ref.service, ref.profile, forced.credentials);
    }
  } catch (err) {
    if (err instanceof CliError && SESSION_FAILURES.has(err.code)) throw err;
    result = { valid: false, error: failureText(err) };
  }

  return {
    ...ref,
    status: result.valid ? 'ok' : 'invalid',
    info: result.info,
    error: result.error,
  };
}

/** Test one configured profile now; PROFILE_NOT_FOUND when it is not configured. */
export async function getProfileStatus(
  service: ServiceName,
  profile: string,
  options?: { sessionStatus?: SessionStatusSource },
): Promise<ProfileStatus> {
  const ref = (await listProfileRefs()).find((r) => r.service === service && r.profile === profile);
  if (!ref) throw profileNotFoundError(service, profile);
  return checkProfile(ref, true, options?.sessionStatus);
}

export async function getProfileStatuses(options?: { test?: boolean; sessionStatus?: SessionStatusSource }): Promise<ProfileStatus[]> {
  const shouldTest = options?.test !== false;
  const refs = await listProfileRefs();
  const statuses: ProfileStatus[] = [];

  for (const ref of refs) {
    statuses.push(await checkProfile(ref, shouldTest, options?.sessionStatus));
  }

  return statuses;
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/**
 * Progress indicator on stderr. Returns null when stderr is not a TTY, so piped
 * or redirected output stays clean.
 */
function createSpinner(): { start: (label: string, index: number, total: number) => void; stop: () => void } | null {
  if (!process.stderr.isTTY) {
    return null;
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  let frame = 0;

  return {
    start(label: string, index: number, total: number): void {
      frame = 0;
      const render = () => {
        const spin = SPINNER_FRAMES[frame % SPINNER_FRAMES.length];
        process.stderr.write(`\r\x1b[K  ${spin} checking ${label} (${index}/${total})`);
        frame++;
      };
      render();
      timer = setInterval(render, 80);
    },
    stop(): void {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      process.stderr.write('\r\x1b[K');
    },
  };
}

export function formatStatusLine(s: ProfileStatus, serviceWidth: number, profileWidth: number): string {
  const servicePad = s.service.padEnd(serviceWidth);
  const readOnlyIndicator = s.readOnly ? ' [RO]' : '';
  const profileWithRo = s.profile + readOnlyIndicator;
  const profilePad = profileWithRo.padEnd(profileWidth + 5); // +5 for [RO]

  let statusStr: string;
  let details: string;

  switch (s.status) {
    case 'ok':
      statusStr = 'ok';
      details = s.info || '';
      break;
    case 'invalid':
      statusStr = 'ERR';
      details = s.error || '';
      break;
    case 'no-creds':
      statusStr = 'ERR';
      details = 'no credentials';
      break;
    case 'skipped':
      statusStr = '-';
      details = '';
      break;
  }

  return `${servicePad}  ${profilePad}  ${statusStr.padEnd(3)}  ${details}${descriptionSuffix(s.description)}`.trimEnd();
}

export function registerStatusCommand(program: Command): void {
  const statusCmd = program
    .command('status')
    .description('Show configured profiles and credential status')
    .option('--no-test', 'Skip credential testing');
  addJsonOption(statusCmd, 'Output in JSON format')
    .action(async (options) => {
      try {
        const version = program.version();
        // JSON output mode
        if (options.json) {
          const statuses = await getProfileStatuses({ test: options.test });

          // Group profiles by service
          const services: Record<string, Array<Omit<ProfileStatus, 'service'>>> = {};
          for (const s of statuses) {
            const { service, ...rest } = s;
            if (!services[service]) {
              services[service] = [];
            }
            services[service].push(rest);
          }
          const where = isRemoteMode()
            ? { hub: hub().url, canManageProfiles: await remoteCanManageProfiles() }
            : { configDir: CONFIG_DIR };
          const output = { version, ...where, services };
          writeJson(output, 2);
          return;
        }

        // Human-readable output
        console.log(`agentio v${version}`);
        console.log(isRemoteMode() ? `Hub: ${hub().url}\n` : `Config: ${CONFIG_DIR}\n`);

        const refs = await listProfileRefs();

        if (refs.length === 0) {
          console.log('No profiles configured.');
          console.log('Run: agentio <service> profile add');
          return;
        }

        // Widths come from the profile list, which is known before any check runs
        const serviceWidth = Math.max(...refs.map((r) => r.service.length));
        const profileWidth = Math.max(...refs.map((r) => r.profile.length));

        // Print each profile as soon as its own check finishes, so a slow or
        // unreachable service does not hold back everything already tested
        const shouldTest = options.test !== false;
        const spinner = shouldTest ? createSpinner() : null;

        for (let i = 0; i < refs.length; i++) {
          const ref = refs[i];
          spinner?.start(`${ref.service} ${ref.profile}`, i + 1, refs.length);
          let status: ProfileStatus;
          try {
            status = await checkProfile(ref, shouldTest);
          } finally {
            spinner?.stop();
          }
          console.log(formatStatusLine(status, serviceWidth, profileWidth));
        }
      } catch (error) {
        console.error('Error:', error instanceof Error ? error.message : 'Unknown error');
        process.exit(1);
      }
    });

  addExamples(
    statusCmd,
    `Examples:

  # show every configured profile and test its credentials
  agentio status

  # show profiles without making test API calls (fast; no network)
  agentio status --no-test

  # JSON output (good for piping to jq or another agent)
  agentio status --json`,
  );
}
