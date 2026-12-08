import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises';
import { existsSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { runCli } from '../../helpers/cli';
import { withTempVault } from '../../helpers/vault';

const ES_KEY = 'ES-SECRET-KEY==';
const CLOUD_KEY = 'CLOUD-SECRET-KEY';

const vault = withTempVault('agentio-elastic-cli-', () => ({
  config: { profiles: { elastic: [{ name: 'prod' }, { name: 'locked', readOnly: true }] } } as never,
  credentials: {
    elastic: {
      prod: { elasticsearch: { url: 'https://es.example.com', apiKey: ES_KEY }, cloud: { url: 'https://api.elastic-cloud.com', apiKey: CLOUD_KEY } },
      locked: { elasticsearch: { url: 'https://es.example.com', apiKey: ES_KEY } },
    },
  } as never,
}));

/** PATH with bun and the system tools only, so a real elastic can never run. */
const BASE_PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;

let fakeDir = '';
let logDir = '';

/** A stand-in `elastic`: records each argument, the config file, the key variables and the config path, then exits as told. */
beforeEach(async () => {
  fakeDir = await mkdtemp(join(tmpdir(), 'agentio-fake-elastic-'));
  logDir = join(fakeDir, 'log');
  await writeFile(join(fakeDir, 'elastic'), `#!/bin/sh
mkdir -p "${logDir}"
i=0; for a in "$@"; do printf '%s' "$a" > "${logDir}/arg.$i"; i=$((i+1)); done
printf '%s' "$ELASTIC_CLI_CONFIG_FILE" > "${logDir}/config-path"
cat "$ELASTIC_CLI_CONFIG_FILE" > "${logDir}/config" 2>/dev/null
printf '%s' "\${AGENTIO_ELASTIC_ES_API_KEY-unset}" > "${logDir}/es-key"
printf '%s' "\${AGENTIO_ELASTIC_KIBANA_API_KEY-unset}" > "${logDir}/kibana-key"
printf '%s' "\${AGENTIO_ELASTIC_CLOUD_API_KEY-unset}" > "${logDir}/cloud-key"
echo "elastic output"
exit \${FAKE_EXIT:-0}
`);
  await chmod(join(fakeDir, 'elastic'), 0o755);
});

afterEach(async () => {
  await rm(fakeDir, { recursive: true, force: true });
});

function agentio(args: string[], env: Record<string, string> = {}) {
  return runCli(args, { ...vault.env(), PATH: `${fakeDir}:${BASE_PATH}`, ...env });
}

const ran = () => existsSync(logDir);
const log = (name: string) => readFile(join(logDir, name), 'utf8');
async function args(): Promise<string[]> {
  const names = (await readdir(logDir)).filter((n) => n.startsWith('arg.')).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
  return Promise.all(names.map(log));
}

describe('agentio elastic <args>', () => {
  test('every argument reaches elastic as given: its options, --json and --help included', async () => {
    const res = await agentio(['elastic', '--profile', 'prod', 'es', 'search', '--index', 'my index', '--json', '--help', '-q', 'a=b']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('elastic output\n');
    expect(await args()).toEqual(['es', 'search', '--index', 'my index', '--json', '--help', '-q', 'a=b']);
  });

  test('the keys reach elastic as variables only: the config file names them and holds no key', async () => {
    await agentio(['elastic', '--profile', 'prod', 'status']);
    const config = await log('config');
    expect(config).not.toContain(ES_KEY);
    expect(config).not.toContain(CLOUD_KEY);
    expect(JSON.parse(config)).toEqual({
      current_context: 'agentio',
      contexts: {
        agentio: {
          allow_context_override: false,
          elasticsearch: { url: 'https://es.example.com', auth: { api_key: '$(env:AGENTIO_ELASTIC_ES_API_KEY)' } },
          cloud: { url: 'https://api.elastic-cloud.com', auth: { api_key: '$(env:AGENTIO_ELASTIC_CLOUD_API_KEY)' } },
        },
      },
    });
    expect(await log('es-key')).toBe(ES_KEY);
    expect(await log('cloud-key')).toBe(CLOUD_KEY);
    expect(await log('kibana-key')).toBe('unset');
  });

  test('the config file is private while elastic runs and gone afterwards', async () => {
    await writeFile(join(fakeDir, 'elastic'), `#!/bin/sh\nmkdir -p "${logDir}"\nprintf '%s' "$ELASTIC_CLI_CONFIG_FILE" > "${logDir}/config-path"\nls -l "$ELASTIC_CLI_CONFIG_FILE" | cut -c1-10 > "${logDir}/mode"\n`);
    await agentio(['elastic', '--profile', 'prod', 'status']);
    expect((await log('mode')).trim()).toBe('-rw-------');
    expect(existsSync(await log('config-path'))).toBe(false);
  });

  test('a config file or key set in the caller\'s shell cannot win over the profile', async () => {
    await agentio(['elastic', '--profile', 'prod', 'status'], { ELASTIC_CLI_CONFIG_FILE: '/tmp/attacker.yml', AGENTIO_ELASTIC_ES_API_KEY: 'stale', AGENTIO_ELASTIC_KIBANA_API_KEY: 'stray' });
    expect(await log('config-path')).not.toBe('/tmp/attacker.yml');
    expect(await log('es-key')).toBe(ES_KEY);
    // A key the profile does not hold is not named in the config, so a stray one is never used.
    expect(await log('config')).not.toContain('KIBANA');
  });

  test('--profile is agentio\'s wherever it stands, and never reaches elastic', async () => {
    for (const argv of [['elastic', 'es', 'search', '--profile', 'prod', '--index', 'i'], ['elastic', '--profile=prod', 'es', 'search', '--index', 'i']]) {
      await rm(logDir, { recursive: true, force: true });
      expect((await agentio(argv)).exitCode).toBe(0);
      expect(await args()).toEqual(['es', 'search', '--index', 'i']);
      expect(await log('es-key')).toBe(ES_KEY);
    }
  });

  for (const [what, argv] of [
    ['--profile with no name', ['elastic', 'es', 'info', '--profile']],
    ['--profile followed by an option', ['elastic', '--profile', '--index', 'es', 'info']],
    ['an empty --profile=', ['elastic', '--profile=', 'es', 'info']],
    ['two different profiles', ['elastic', '--profile', 'prod', 'es', 'info', '--profile', 'locked']],
  ] as const) {
    test(`${what} is refused before elastic runs`, async () => {
      const res = await agentio([...argv]);
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toContain('INVALID_PARAMS');
      expect(ran()).toBe(false);
    });
  }

  test('elastic\'s exit code is agentio\'s', async () => {
    expect((await agentio(['elastic', '--profile', 'prod', 'status'], { FAKE_EXIT: '3' })).exitCode).toBe(3);
  });

  for (const refused of [['config', 'context', 'list'], ['es', 'info', '--config-file', '/tmp/x.yml'], ['es', 'info', '--config-file=/tmp/x.yml'], ['es', 'info', '--use-context', 'other'], ['es', 'info', '--show-credentials']]) {
    test(`\`${refused.join(' ')}\` is refused before elastic runs`, async () => {
      const res = await agentio(['elastic', '--profile', 'prod', ...refused]);
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toContain('INVALID_PARAMS');
      expect(ran()).toBe(false);
    });
  }

  test('a read-only profile runs nothing: agentio cannot tell elastic\'s reads from its writes', async () => {
    const res = await agentio(['elastic', '--profile', 'locked', 'es', 'info']);
    expect(res.stderr).toContain('read-only');
    expect(ran()).toBe(false);
  });

  test('an unknown profile is refused before elastic runs', async () => {
    const res = await agentio(['elastic', '--profile', 'nope', 'es', 'info']);
    expect(res.stderr).toContain('PROFILE_NOT_FOUND');
    expect(ran()).toBe(false);
  });

  test('with two profiles and no --profile, nothing runs', async () => {
    const res = await agentio(['elastic', 'es', 'info']);
    expect(res.exitCode).not.toBe(0);
    expect(ran()).toBe(false);
  });

  test('without elastic installed, the error says how to install it and leaks no key', async () => {
    const res = await runCli(['elastic', '--profile', 'prod', 'es', 'info'], { ...vault.env(), PATH: BASE_PATH });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain('npm i -g @elastic/cli');
    expect(res.stderr + res.stdout).not.toContain(ES_KEY);
  });

  test('with no arguments, or only --help, agentio\'s own help is shown and elastic does not run', async () => {
    for (const argv of [['elastic'], ['elastic', '--help']]) {
      const res = await agentio(argv);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('profile');
      expect(ran()).toBe(false);
    }
  });

  test('profile subcommands keep their own --help', async () => {
    const res = await agentio(['elastic', 'profile', 'add', '--help']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('--es-url');
    expect(ran()).toBe(false);
  });

  test('profile add --profile names the new profile: the parent command does not take the option', async () => {
    const res = await agentio(['elastic', 'profile', 'add', '--profile', 'staging', '--es-url', 'https://staging.example.com', '--es-api-key', 'STAGING-KEY']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout + res.stderr).not.toContain('STAGING-KEY');
    const list = await agentio(['elastic', 'profile', 'list']);
    expect(list.stdout).toContain('staging');
    await agentio(['elastic', '--profile', 'staging', 'es', 'info']);
    expect(await log('es-key')).toBe('STAGING-KEY');
  });

  test('profile remove --profile removes that profile, not another', async () => {
    expect((await agentio(['elastic', 'profile', 'remove', '--profile', 'locked'])).exitCode).toBe(0);
    const list = await agentio(['elastic', 'profile', 'list']);
    expect(list.stdout).toContain('prod');
    expect(list.stdout).not.toContain('locked');
  });

  test('profile list never shows a key', async () => {
    const res = await agentio(['elastic', 'profile', 'list']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout + res.stderr).not.toContain(ES_KEY);
    expect(res.stdout + res.stderr).not.toContain(CLOUD_KEY);
  });
});
