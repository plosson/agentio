import { required } from '../../../src/utils/required';
import { describe, expect, test } from 'bun:test';
import { installGuide, INSTALL_COMMAND } from '../../../src/daemon/install-guide';
import { createRequestHandler } from '../../../src/daemon/api';
import {
  toBase64url,
  fromBase64url,
  creationOptionsFromJSON,
  requestOptionsFromJSON,
  credentialToJSON,
  passkeyNameGuess,
  parseHandoffHash,
  handoffCallback,
  parseBridgeReply,
  accessCell,
  accountShown,
  accessLevel,
  problemsFirst,
  replacementLine,
  scopeLines,
  matchesService,
  addCommand,
  canWrite,
  clockTime,
  countdown,
  effectiveStatus,
  escapeHtml,
  fixCommand,
  groupProfiles,
  html,
  hubSummary,
  linkLabel,
  matchesFilter,
  allowWritesCommand,
  isSilent,
  listSummary,
  machineSeen,
  serviceNames,
  welcomeServices,
  loginCommand,
  connectPrompt,
  mcpUrl,
  mcpAddCommand,
  machineCanUse,
  machinesUsing,
  paneOf,
  parseRoute,
  recentlySeen,
  attention,
  attentionParts,
  overviewStatus,
  plural,
  presetInput,
  rateLabel,
  readRate,
  raw,
  reachableRefs,
  reauthCommand,
  refOf,
  relativeTime,
  routeHash,
  scopeIncludes,
  seenToday,
  shellQuote,
  shortDate,
  statusWord,
  tabOf,
  toggleScope,
  chartColours,
  commandService,
  failureChip,
  OTHER_SERVICES,
  splitRef,
  usageDays,
  usageShare,
  usageStacks,
  type Key,
  type ProfileRow,
  type TestResult,
} from '../../../src/daemon/ui/model';

const NOW = new Date(2026, 9, 1, 14, 5, 0).getTime(); // Oct 1 2026, 14:05 local time
const MIN = 60_000;
const DAY = 86_400_000;

describe('escaping', () => {
  test('escapeHtml neutralises every character that can open markup or an attribute', () => {
    expect(escapeHtml(`<img src=x onerror="alert('1')">&`)).toBe('&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;&amp;');
    expect(escapeHtml(undefined)).toBe('');
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(0)).toBe('0');
  });

  test('html escapes interpolations by default', () => {
    const name = '<script>alert(1)</script>';
    expect(html`<b>${name}</b>`.__html).toBe('<b>&lt;script&gt;alert(1)&lt;/script&gt;</b>');
  });

  test('html keeps raw() and nested html as markup, joins arrays, drops empty values', () => {
    const items = ['a', '<b>'].map((x) => html`<li>${x}</li>`);
    expect(html`<ul>${items}</ul>`.__html).toBe('<ul><li>a</li><li>&lt;b&gt;</li></ul>');
    expect(html`${raw('<hr>')}`.__html).toBe('<hr>');
    expect(html`[${null}${undefined}${false}${0}]`.__html).toBe('[0]');
  });

  test('an object that only looks like markup is escaped, not trusted', () => {
    expect(html`${{ toString: () => '<i>' }}`.__html).toBe('&lt;i&gt;');
  });
});

describe('routes', () => {
  test('#usage is a tab of its own', () => {
    expect(parseRoute('#usage')).toEqual({ view: 'usage' });
    expect(tabOf({ view: 'usage' })).toBe('usage');
  });

  test('known screens and the default', () => {
    for (const view of ['overview', 'machines', 'profiles', 'access', 'settings', 'add', 'connect', 'key'] as const) {
      expect(parseRoute(`#${view}`)).toEqual({ view });
    }
    expect(parseRoute('')).toEqual({ view: 'overview' });
    expect(parseRoute('#')).toEqual({ view: 'overview' });
    expect(parseRoute('#nonsense')).toEqual({ view: 'overview' });
    expect(parseRoute('#machines=1')).toEqual({ view: 'overview' });
    expect(parseRoute('#__proto__')).toEqual({ view: 'overview' });
  });

  test('the approval link the CLI prints keeps working', () => {
    expect(parseRoute('#authorize=KQ7M-2XWD')).toEqual({ view: 'authorize', code: 'KQ7M-2XWD' });
    expect(parseRoute('#authorize=')).toEqual({ view: 'overview' });
  });

  test('ids and refs survive a round trip, whatever they contain', () => {
    const awkward = ['plain', 'with space', 'a=b', 'slash/inside', 'per%cent', 'hash#tag', 'é'];
    for (const name of awkward) {
      const machine = { view: 'machine', id: name } as const;
      expect(parseRoute(routeHash(machine))).toEqual(machine);
      const profile = { view: 'profile', ref: `gmail/${name}` } as const;
      expect(parseRoute(routeHash(profile))).toEqual(profile);
    }
  });

  test('a profile route needs service/name', () => {
    expect(parseRoute('#profile=gmail')).toEqual({ view: 'overview' });
    expect(parseRoute('#profile=/work')).toEqual({ view: 'overview' });
  });

  test('a mangled percent-encoding falls back to the Overview instead of throwing', () => {
    expect(parseRoute('#machine=%E0%A4%A')).toEqual({ view: 'overview' });
  });

  test('tabOf highlights the parent tab', () => {
    expect(tabOf({ view: 'machine', id: 'x' })).toBe('machines');
    expect(tabOf({ view: 'access' })).toBe('machines');
    expect(tabOf({ view: 'connect' })).toBe('machines');
    expect(tabOf({ view: 'key' })).toBe('machines');
    expect(tabOf({ view: 'profile', ref: 'a/b' })).toBe('profiles');
    expect(tabOf({ view: 'add' })).toBe('profiles');
    expect(tabOf({ view: 'authorize', code: 'X' })).toBeNull();
    expect(tabOf({ view: 'settings' })).toBe('settings');
    expect(tabOf({ view: 'overview' })).toBe('overview');
  });
});

describe('panes', () => {
  test('Profiles and Machines have a list; a chosen row opens beside it', () => {
    expect(paneOf(parseRoute('#profiles'))).toEqual({ list: 'profiles', selected: false });
    expect(paneOf(parseRoute('#profile=gmail/me@example.com'))).toEqual({ list: 'profiles', selected: true });
    expect(paneOf(parseRoute('#machines'))).toEqual({ list: 'machines', selected: false });
    expect(paneOf(parseRoute('#machine=k_123'))).toEqual({ list: 'machines', selected: true });
  });

  test('every other page fills the space right of the sidebar, with no list', () => {
    for (const hash of ['#overview', '#access', '#add', '#connect', '#key', '#settings', '#authorize=KQ7M-2XWD', '', '#nonsense', '#profile=', '#profile=noslash', '#machine=']) {
      expect(paneOf(parseRoute(hash))).toEqual({ list: null, selected: false });
    }
  });

  test('a ref or id that looks like a section name is still a chosen row', () => {
    expect(paneOf(parseRoute('#machine=profiles'))).toEqual({ list: 'machines', selected: true });
    expect(paneOf(parseRoute('#profile=machines/profiles'))).toEqual({ list: 'profiles', selected: true });
  });
});

describe('times', () => {
  test('relativeTime steps', () => {
    expect(relativeTime(undefined, NOW)).toBe('never');
    expect(relativeTime('', NOW)).toBe('never');
    expect(relativeTime('not a date', NOW)).toBe('never');
    expect(relativeTime(NOW - 10_000, NOW)).toBe('just now');
    expect(relativeTime(NOW + 5 * MIN, NOW)).toBe('just now'); // clock skew never says "in the future"
    expect(relativeTime(NOW - 5 * MIN, NOW)).toBe('5 min ago');
    expect(relativeTime(NOW - 3 * 3_600_000, NOW)).toBe('3 h ago');
    expect(relativeTime(NOW - DAY - 1000, NOW)).toBe('yesterday');
    expect(relativeTime(NOW - 3 * DAY, NOW)).toBe('3 days ago');
    expect(relativeTime(new Date(2026, 8, 2, 12).toISOString(), NOW)).toBe('Sep 2');
    expect(relativeTime(new Date(2025, 11, 24, 12).getTime(), NOW)).toBe('Dec 24, 2025');
  });

  test('shortDate and clockTime', () => {
    expect(shortDate(new Date(2026, 0, 5, 12).getTime(), NOW)).toBe('Jan 5');
    expect(clockTime(NOW)).toBe('14:05');
    expect(clockTime(new Date(2026, 9, 1, 9, 7).getTime())).toBe('09:07');
  });
});

describe('commands', () => {
  test('safe words are left alone', () => {
    expect(shellQuote('plosson@gmail.com')).toBe('plosson@gmail.com');
    expect(shellQuote('hex-rays.atlassian.net')).toBe('hex-rays.atlassian.net');
  });

  test('anything else is single-quoted, including quotes and the empty string', () => {
    expect(shellQuote('my work')).toBe("'my work'");
    expect(shellQuote("o'brien")).toBe("'o'\\''brien'");
    expect(shellQuote('$(rm -rf ~)')).toBe("'$(rm -rf ~)'");
    expect(shellQuote('')).toBe("''");
  });

  test('the commands the screens show', () => {
    expect(reauthCommand('gmail', 'work')).toBe('agentio profile reauth gmail work');
    expect(reauthCommand('gmail', 'my work')).toBe("agentio profile reauth gmail 'my work'");
    expect(addCommand('jira')).toBe('agentio jira profile add');
    expect(loginCommand('https://agentio.chuut.com')).toBe('agentio login https://agentio.chuut.com');
  });

  test('the prompt for an agent points at this hub\'s install.md, which shows the same commands as the page', () => {
    expect(connectPrompt('https://agentio.chuut.com')).toBe('Set up agentio so you can use my profiles: follow https://agentio.chuut.com/install.md');
    expect(connectPrompt('http://127.0.0.1:7890')).toEndWith(' http://127.0.0.1:7890/install.md');
    const guide = installGuide('https://agentio.chuut.com');
    expect(guide).toContain(`    ${INSTALL_COMMAND}\n`);
    for (const origin of ['https://agentio.chuut.com', 'http://127.0.0.1:7890', 'http://hub-1.local:80']) {
      expect(installGuide(origin)).toContain(`    ${loginCommand(origin)}\n`);
    }
  });

  test('the MCP tab points at this hub\'s /mcp, the route the daemon serves', async () => {
    expect(mcpUrl('https://agentio.chuut.com')).toBe('https://agentio.chuut.com/mcp');
    expect(mcpUrl('http://127.0.0.1:7890')).toBe('http://127.0.0.1:7890/mcp');
    expect(mcpAddCommand('https://agentio.chuut.com')).toBe('claude mcp add --transport http agentio https://agentio.chuut.com/mcp');
    expect(mcpAddCommand('http://hub-1.local:80')).toBe('claude mcp add --transport http agentio http://hub-1.local:80/mcp');
    // An origin the shell would split or expand is quoted, as loginCommand does.
    expect(mcpAddCommand("http://a'b")).toBe(`claude mcp add --transport http agentio 'http://a'\\''b/mcp'`);
    expect(mcpAddCommand('http://a b')).toBe("claude mcp add --transport http agentio 'http://a b/mcp'");
    expect(mcpAddCommand('http://$(x)')).toBe("claude mcp add --transport http agentio 'http://$(x)/mcp'");
    const res = await createRequestHandler({ version: 'test' })(
      new Request(mcpUrl('http://hub'), { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) }),
      { requestIP: () => null },
    );
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  test('fixCommand reauths where the plugin supports it, else adds the profile again by name', () => {
    expect(fixCommand('gmail', 'work', true)).toBe('agentio profile reauth gmail work');
    expect(fixCommand('discourse', 'bot', false)).toBe('agentio discourse profile add --profile bot');
    expect(fixCommand('notes', 'my work', false)).toBe("agentio notes profile add --profile 'my work'");
  });

  test('plural', () => {
    expect(plural(0, 'profile')).toBe('0 profiles');
    expect(plural(1, 'profile')).toBe('1 profile');
    expect(plural(11, 'machine')).toBe('11 machines');
  });
});

const row = (service: string, profile: string, extra: Partial<ProfileRow> = {}): ProfileRow =>
  ({ service, profile, readOnly: false, status: 'skipped', ...extra });
const key = (name: string, extra: Partial<Key> = {}): Key =>
  ({ id: `id-${name}`, name, allowedProfiles: '*', readOnly: false, canManageProfiles: false, createdAt: new Date(NOW - 10 * DAY).toISOString(), ...extra });

const ALL = ['gmail/perso', 'gmail/work', 'jira/hex-rays'];

describe('who can use what', () => {
  test('a cell says Write only when neither the machine nor the profile is read-only', () => {
    const p = row('gmail', 'work');
    expect(accessCell(key('mac'), p)).toBe('Write');
    expect(accessCell(key('mac', { readOnly: true }), p)).toBe('Read');
    expect(accessCell(key('mac'), row('gmail', 'work', { readOnly: true }))).toBe('Read');
    expect(accessCell(key('ci', { allowedProfiles: ['jira/hex-rays'] }), p)).toBe('None');
    expect(canWrite({ readOnly: false }, { readOnly: false })).toBe(true);
  });

  test('refs are service/name, and * includes everything', () => {
    expect(refOf({ service: 'gmail', profile: 'my work' })).toBe('gmail/my work');
    expect(scopeIncludes({ allowedProfiles: '*' }, 'anything/x')).toBe(true);
    expect(scopeIncludes({ allowedProfiles: ['gmail/work'] }, 'gmail/perso')).toBe(false);
  });

  test('toggleScope adds and removes, sorted, without duplicates', () => {
    expect(toggleScope({ allowedProfiles: ['jira/hex-rays'] }, 'gmail/work', ALL)).toEqual({ allowedProfiles: ['gmail/work', 'jira/hex-rays'] });
    expect(toggleScope({ allowedProfiles: ['gmail/work', 'jira/hex-rays'] }, 'gmail/work', ALL)).toEqual({ allowedProfiles: ['jira/hex-rays'] });
  });

  test('a machine on every profile loses one: the explicit list of all the others', () => {
    expect(toggleScope({ allowedProfiles: '*' }, 'gmail/work', ALL)).toEqual({ allowedProfiles: ['gmail/perso', 'jira/hex-rays'] });
  });

  test('references to deleted profiles are dropped, since the daemon rejects them', () => {
    expect(toggleScope({ allowedProfiles: ['gone/old', 'gmail/work'] }, 'jira/hex-rays', ALL)).toEqual({ allowedProfiles: ['gmail/work', 'jira/hex-rays'] });
  });

  test('removing the last profile is refused: revoke the machine instead', () => {
    const result = toggleScope({ allowedProfiles: ['gmail/work'] }, 'gmail/work', ALL);
    expect(result).toEqual({ error: 'A machine needs at least one profile. To cut it off, revoke it from its page.' });
    const stale = toggleScope({ allowedProfiles: ['gone/old', 'gmail/work'] }, 'gmail/work', ALL);
    expect('error' in stale).toBe(true);
  });

  test('toggling a ref that is not in allRefs never returns it', () => {
    expect(toggleScope({ allowedProfiles: ['gmail/work'] }, 'gone/old', ALL)).toEqual({ allowedProfiles: ['gmail/work'] });
    expect(toggleScope({ allowedProfiles: ['gone/old'] }, 'gone/new', ALL)).toEqual({ error: 'A machine needs at least one profile. To cut it off, revoke it from its page.' });
  });

  test('machinesUsing lists who can reach a profile and whether they can write, by name', () => {
    const keys = [key('old-vps', { readOnly: true }), key('ci', { allowedProfiles: ['jira/hex-rays'] }), key('macbook')];
    expect(machinesUsing(keys, row('gmail', 'work')).map((m) => [m.key.name, m.canWrite])).toEqual([['macbook', true], ['old-vps', false]]);
    expect(machinesUsing([], row('gmail', 'work'))).toEqual([]);
  });

  test('reachableRefs is what a revoked machine could read', () => {
    expect(reachableRefs({ allowedProfiles: '*' }, ALL)).toEqual(ALL);
    expect(reachableRefs({ allowedProfiles: ['jira/hex-rays', 'gone/old'] }, ALL)).toEqual(['jira/hex-rays']);
  });

  test('machineCanUse wording', () => {
    expect(machineCanUse(key('a'), ALL)).toBe('all 3 profiles');
    expect(machineCanUse(key('a'), ['gmail/work'])).toBe('all 1 profile');
    expect(machineCanUse(key('a', { allowedProfiles: ['jira/hex-rays'] }), ALL)).toBe('jira / hex-rays');
    expect(machineCanUse(key('a', { allowedProfiles: ['gmail/work', 'jira/hex-rays'] }), ALL)).toBe('2 profiles');
    expect(machineCanUse(key('a', { allowedProfiles: ['gone/old'] }), ALL)).toBe('no profiles');
  });

  test('silent after 30 days without use; never used counts from creation', () => {
    expect(isSilent(key('a', { lastUsedAt: new Date(NOW - 31 * DAY).toISOString() }), NOW)).toBe(true);
    expect(isSilent(key('a', { lastUsedAt: new Date(NOW - 29 * DAY).toISOString() }), NOW)).toBe(false);
    expect(isSilent(key('a', { createdAt: new Date(NOW - 40 * DAY).toISOString() }), NOW)).toBe(true);
    expect(isSilent(key('a', { createdAt: new Date(NOW - 2 * DAY).toISOString() }), NOW)).toBe(false);
    expect(isSilent(key('a', { createdAt: 'garbage' }), NOW)).toBe(false);
    expect(seenToday(key('a', { lastUsedAt: new Date(NOW - 3_600_000).toISOString() }), NOW)).toBe(true);
    expect(seenToday(key('a'), NOW)).toBe(false);
  });
});

describe('access presets', () => {
  test('read everything is the read-only default', () => {
    expect(presetInput({ kind: 'read-all' }, 'build-box')).toEqual({ name: 'build-box', allowedProfiles: '*', readOnly: true, canManageProfiles: false });
  });

  test('same as copies the other machine, without sharing its array', () => {
    const other = key('macbook', { allowedProfiles: ['gmail/work'], canManageProfiles: true });
    const input = presetInput({ kind: 'same-as', key: other }, 'build-box');
    expect(input).toEqual({ name: 'build-box', allowedProfiles: ['gmail/work'], readOnly: false, canManageProfiles: true });
    (input.allowedProfiles as string[]).push('x/y');
    expect(other.allowedProfiles).toEqual(['gmail/work']);
  });

  test('same as copies the request limit too, unlimited included', () => {
    expect(presetInput({ kind: 'same-as', key: key('a', { requestsPerMinute: null }) }, 'b')).toMatchObject({ requestsPerMinute: null });
    expect(presetInput({ kind: 'same-as', key: key('a', { requestsPerMinute: 600 }) }, 'b')).toMatchObject({ requestsPerMinute: 600 });
    expect(presetInput({ kind: 'same-as', key: key('a') }, 'b')).not.toHaveProperty('requestsPerMinute');
  });

  test('choose needs at least one profile and never grants profile management', () => {
    expect(presetInput({ kind: 'choose', refs: ['jira/hex-rays', 'gmail/work', 'gmail/work'], readOnly: true }, 'ci'))
      .toEqual({ name: 'ci', allowedProfiles: ['gmail/work', 'jira/hex-rays'], readOnly: true, canManageProfiles: false });
    expect(() => presetInput({ kind: 'choose', refs: [], readOnly: true }, 'ci')).toThrow('Choose at least one profile');
  });
});

describe('statuses', () => {
  test('a test result taken in this session wins over the page load', () => {
    const p = row('gmail', 'work', { status: 'skipped' });
    const results = new Map<string, TestResult>([['gmail/work', { status: 'invalid', detail: 'invalid_grant', at: NOW }]]);
    expect(effectiveStatus(p, results)).toEqual({ status: 'invalid', detail: 'invalid_grant', at: NOW });
    expect(effectiveStatus(p, new Map())).toEqual({ status: 'skipped', detail: '' });
    expect(effectiveStatus(row('whatsapp', 'work', { status: 'ok', info: '+32 4…' }), new Map())).toEqual({ status: 'ok', detail: '+32 4…' });
    expect(effectiveStatus(row('x', 'y', { status: 'invalid', error: 'boom', info: 'acct' }), new Map()).detail).toBe('boom');
  });

  test('status words: a symbol and a word for every status, never colour alone', () => {
    expect(statusWord('ok', false)).toEqual({ symbol: '✓', word: 'Working', tone: 'ok' });
    expect(statusWord('ok', true)).toEqual({ symbol: '✓', word: 'Connected', tone: 'ok' });
    expect(statusWord('invalid', false)).toEqual({ symbol: '✗', word: 'Failed', tone: 'bad' });
    expect(statusWord('no-creds', false)).toEqual({ symbol: '!', word: 'No credentials', tone: 'warn' });
    expect(statusWord('testing', false)).toEqual({ symbol: '⟳', word: 'Testing…', tone: 'neutral' });
    expect(statusWord('skipped', false)).toEqual({ symbol: '○', word: 'Not tested', tone: 'neutral' });
  });

  test('a status the page does not know reads as not tested, not as working', () => {
    expect(statusWord('exploded', false)).toEqual({ symbol: '○', word: 'Not tested', tone: 'neutral' });
    expect(statusWord('', true)).toEqual({ symbol: '○', word: 'Not tested', tone: 'neutral' });
  });

  test('groups by display name, profiles by name', () => {
    const names: Record<string, string> = { gmail: 'Gmail', jira: 'Jira', notes: 'Apple Notes' };
    const groups = groupProfiles([row('jira', 'hex-rays'), row('gmail', 'work'), row('notes', 'macmini'), row('gmail', 'perso')], (s) => names[s] ?? s);
    expect(groups.map((g) => [g.name, g.rows.map((r) => r.profile)])).toEqual([
      ['Apple Notes', ['macmini']], ['Gmail', ['perso', 'work']], ['Jira', ['hex-rays']],
    ]);
    expect(groupProfiles([], (s) => s)).toEqual([]);
  });
});

describe('hub summary', () => {
  test('hub summary', () => {
    const rows = [row('gmail', 'work'), row('gmail', 'perso'), row('jira', 'hex-rays')];
    const results = new Map<string, TestResult>([
      ['gmail/work', { status: 'invalid', detail: 'x', at: NOW - 5 * MIN }],
      ['gmail/perso', { status: 'ok', detail: '', at: NOW - 2 * MIN }],
      ['deleted/one', { status: 'ok', detail: '', at: NOW }],
    ]);
    const keys = [
      key('macbook', { lastUsedAt: new Date(NOW - MIN).toISOString() }),
      key('old-vps', { lastUsedAt: new Date(NOW - 41 * DAY).toISOString() }),
    ];
    expect(hubSummary(rows, keys, results, NOW)).toEqual({
      profiles: 3, working: 1, failing: 1, notTested: 1, testedAt: NOW - 2 * MIN, machines: 2, seenToday: 1, silent: 1,
    });
    expect(hubSummary([], [], new Map(), NOW)).toEqual({ profiles: 0, working: 0, failing: 0, notTested: 0, machines: 0, seenToday: 0, silent: 0 });
  });
});

describe('filtering profiles', () => {
  const names: Record<string, string> = { gmail: 'Gmail', gcal: 'Google Calendar', notes: 'Apple Notes' };
  const name = (s: string) => names[s] ?? s;
  const work = row('gmail', 'work', { info: 'palosson@hex-rays.com' });

  test('an empty or blank filter keeps everything', () => {
    expect(matchesFilter(work, '', name)).toBe(true);
    expect(matchesFilter(work, '   ', name)).toBe(true);
  });

  test('matches the profile name, the service id, its display name or the account, ignoring case', () => {
    expect(matchesFilter(work, 'WORK', name)).toBe(true);
    expect(matchesFilter(work, 'gmail', name)).toBe(true);
    expect(matchesFilter(row('gcal', 'perso'), 'google', name)).toBe(true);
    expect(matchesFilter(work, 'hex-rays', name)).toBe(true);
    expect(matchesFilter(work, 'perso', name)).toBe(false);
  });

  test('every word must match, in any order', () => {
    expect(matchesFilter(work, 'work gmail', name)).toBe(true);
    expect(matchesFilter(work, 'gmail  work ', name)).toBe(true);
    expect(matchesFilter(work, 'gmail perso', name)).toBe(false);
  });

  test('text is matched literally, not as a pattern', () => {
    expect(matchesFilter(row('sql', 'a.b'), 'a.b', name)).toBe(true);
    expect(matchesFilter(row('sql', 'axb'), 'a.b', name)).toBe(false);
    expect(matchesFilter(row('sql', 'x'), '(', name)).toBe(false);
  });

  test('matches the account and the link the hub shows for the profile', () => {
    const notes = row('notes', 'mac', { account: 'me@icloud.com', url: 'https://mac.tail1.ts.net' });
    expect(matchesFilter(notes, 'icloud', name)).toBe(true);
    expect(matchesFilter(notes, 'tail1', name)).toBe(true);
    expect(matchesFilter(row('notes', 'mac'), 'undefined', name)).toBe(false);
  });

  test('a row with no account still filters by its other fields', () => {
    expect(matchesFilter(row('notes', 'macmini'), 'apple mac', name)).toBe(true);
  });
});

describe('read-only', () => {
  test('the command that lifts it names the profile, quoted when needed', () => {
    expect(allowWritesCommand('gmail', 'work')).toBe('agentio gmail profile update --profile work --no-read-only');
    expect(allowWritesCommand('gmail', 'my work')).toBe("agentio gmail profile update --profile 'my work' --no-read-only");
  });
});

describe('link labels', () => {
  test('drop the scheme and a bare trailing slash, keep the rest', () => {
    expect(linkLabel('https://mail.google.com')).toBe('mail.google.com');
    expect(linkLabel('https://mail.google.com/')).toBe('mail.google.com');
    expect(linkLabel('https://github.com/plosson')).toBe('github.com/plosson');
    expect(linkLabel('https://x.example/a/?q=1#f')).toBe('x.example/a/?q=1#f');
  });

  test('plain http stays visible, so an unencrypted link is not mistaken for a safe one', () => {
    expect(linkLabel('http://mac.local:8080')).toBe('http://mac.local:8080');
  });

  test('anything that is not an http(s) URL is shown as is, never altered', () => {
    expect(linkLabel('javascript:alert(1)')).toBe('javascript:alert(1)');
    expect(linkLabel('')).toBe('');
    expect(linkLabel('HTTPS://Upper.example')).toBe('Upper.example');
  });
});

describe('countdown', () => {
  const at = (seconds: number) => new Date(NOW + seconds * 1000).toISOString();

  test('minutes and seconds, padded', () => {
    expect(countdown(at(252), NOW)).toBe('4:12 left');
    expect(countdown(at(60), NOW)).toBe('1:00 left');
    expect(countdown(at(9), NOW)).toBe('0:09 left');
  });

  test('hours when there are any', () => {
    expect(countdown(at(3725), NOW)).toBe('1:02:05 left');
  });

  test('a fraction of a second left still shows as a second, not as ended', () => {
    expect(countdown(new Date(NOW + 400).toISOString(), NOW)).toBe('0:01 left');
  });

  test('at or past the end, or for a date that cannot be read, it has ended', () => {
    expect(countdown(at(0), NOW)).toBe('ended');
    expect(countdown(at(-30), NOW)).toBe('ended');
    expect(countdown('not a date', NOW)).toBe('ended');
    expect(countdown('', NOW)).toBe('ended');
  });
});

describe('access level', () => {
  test('write only when neither side is read-only; otherwise read only, with the reason', () => {
    expect(accessLevel({ readOnly: false }, { readOnly: false })).toEqual({ level: 'Write', reason: '' });
    expect(accessLevel({ readOnly: false }, { readOnly: true })).toEqual({ level: 'Read only', reason: 'because the profile is read-only' });
    expect(accessLevel({ readOnly: true }, { readOnly: false })).toEqual({ level: 'Read only', reason: 'because the machine is read-only' });
    expect(accessLevel({ readOnly: true }, { readOnly: true })).toEqual({ level: 'Read only', reason: 'because both the machine and the profile are read-only' });
  });

  test('agrees with canWrite for every combination', () => {
    for (const k of [true, false]) for (const p of [true, false]) {
      expect(accessLevel({ readOnly: k }, { readOnly: p }).level === 'Write').toBe(canWrite({ readOnly: k }, { readOnly: p }));
    }
  });
});

describe('problems first', () => {
  test('failed, then no credentials, then the rest, each in the order given', () => {
    const rows = [row('gmail', 'a'), row('gmail', 'b', { status: 'no-creds' }), row('gmail', 'c'), row('gmail', 'd')];
    const results = new Map<string, TestResult>([['gmail/d', { status: 'invalid', detail: 'x', at: NOW }]]);
    expect(problemsFirst(rows, results).map((r) => r.profile)).toEqual(['d', 'b', 'a', 'c']);
  });

  test('does not touch its input, and copes with nothing', () => {
    const rows = [row('gmail', 'a'), row('gmail', 'b', { status: 'invalid' })];
    problemsFirst(rows, new Map());
    expect(rows.map((r) => r.profile)).toEqual(['a', 'b']);
    expect(problemsFirst([], new Map())).toEqual([]);
  });

  test('a test that passed in this session lifts a profile the page loaded as failed', () => {
    const rows = [row('gmail', 'a'), row('gmail', 'b', { status: 'invalid' })];
    const results = new Map<string, TestResult>([['gmail/b', { status: 'ok', detail: '', at: NOW }]]);
    expect(problemsFirst(rows, results).map((r) => r.profile)).toEqual(['a', 'b']);
  });
});

describe('matching services', () => {
  const names: Record<string, string> = { gcal: 'Google Calendar', gmail: 'Gmail' };
  const name = (s: string) => names[s] ?? s;

  test('every word, ignoring case, in the id or the display name', () => {
    expect(matchesService('gcal', 'google cal', name)).toBe(true);
    expect(matchesService('gcal', 'GCAL', name)).toBe(true);
    expect(matchesService('gmail', 'google', name)).toBe(false);
    expect(matchesService('gmail', '', name)).toBe(true);
    expect(matchesService('gmail', '   ', name)).toBe(true);
  });

  test('typed text is never a pattern', () => {
    expect(matchesService('gmail', '.*', name)).toBe(false);
    expect(matchesService('gmail', '(', name)).toBe(false);
  });
});

describe('summaries', () => {
  test('listSummary: up to three, then "N more"; never "1 more"', () => {
    expect(listSummary([])).toBe('');
    expect(listSummary(['Gmail'])).toBe('Gmail');
    expect(listSummary(['A', 'B', 'C'])).toBe('A · B · C');
    expect(listSummary(['A', 'B', 'C', 'D'])).toBe('A · B · C · D');
    expect(listSummary(['A', 'B', 'C', 'D', 'E'])).toBe('A · B · C · 2 more');
    expect(listSummary(Array.from({ length: 40 }, (_, i) => `S${i}`))).toBe('S0 · S1 · S2 · 37 more');
    expect(listSummary(['A', 'B', 'C'], 1)).toBe('A · 2 more');
  });

  test('welcomeServices: the featured ones this hub can add, in their order; or every addable one, by name', () => {
    const names: Record<string, string> = { gmail: 'Gmail', gdrive: 'Google Drive', slack: 'Slack', zeta: 'aardvark', sql: 'SQL' };
    const name = (s: string) => names[s] ?? s;
    const addable = ['sql', 'slack', 'gmail', 'gdrive', 'zeta'];
    // A featured service this hub cannot add (or does not know) is left out; the order is the featured order.
    expect(welcomeServices(addable, ['slack', 'notes', 'gmail', 'nope'], false, name)).toEqual({ shown: ['slack', 'gmail'], more: 3 });
    // A service featured twice shows once.
    expect(welcomeServices(addable, ['gmail', 'gmail'], false, name)).toEqual({ shown: ['gmail'], more: 4 });
    // All: by display name, not by id, ignoring case; nothing more to show.
    expect(welcomeServices(addable, ['slack'], true, name)).toEqual({ shown: ['zeta', 'gmail', 'gdrive', 'slack', 'sql'], more: 0 });
    // Nothing featured is addable: every addable one shows, so the page is never empty while services exist.
    expect(welcomeServices(addable, ['notes'], false, name)).toEqual({ shown: ['zeta', 'gmail', 'gdrive', 'slack', 'sql'], more: 0 });
    // A hub with no addable service shows none.
    expect(welcomeServices([], ['gmail'], false, name)).toEqual({ shown: [], more: 0 });
    expect(welcomeServices([], ['gmail'], true, name)).toEqual({ shown: [], more: 0 });
  });

  test('serviceNames: display names, once each, sorted; unknown services fall back to their id', () => {
    const names: Record<string, string> = { gmail: 'Gmail', jira: 'Jira' };
    const name = (s: string) => names[s] ?? s;
    expect(serviceNames([{ service: 'jira' }, { service: 'gmail' }, { service: 'gmail' }, { service: 'zzz-new' }], name)).toEqual(['Gmail', 'Jira', 'zzz-new']);
    expect(serviceNames([], name)).toEqual([]);
  });

  test('serviceNames never shows "undefined" for a service the page has no name for', () => {
    expect(serviceNames([{ service: 'mystery' }], () => undefined as unknown as string)).toEqual(['mystery']);
  });
});

describe('when a machine was last seen', () => {
  test('seen recently: ✓ with the relative time', () => {
    expect(machineSeen(key('a', { lastUsedAt: new Date(NOW - 2 * MIN).toISOString() }), NOW)).toEqual({ symbol: '✓', word: 'Seen 2 min ago', tone: 'ok' });
  });

  test('a clock ahead of ours reads as just now, not as the future', () => {
    expect(machineSeen(key('a', { lastUsedAt: new Date(NOW + 10 * MIN).toISOString() }), NOW).word).toBe('Seen just now');
  });

  test('silent for 30+ days: ! with the number of days', () => {
    expect(machineSeen(key('a', { lastUsedAt: new Date(NOW - 34 * DAY).toISOString() }), NOW)).toEqual({ symbol: '!', word: 'Silent for 34 days', tone: 'warn' });
  });

  test('never used: ○ while new, ! once it is 30+ days old', () => {
    expect(machineSeen(key('a', { createdAt: new Date(NOW - 2 * DAY).toISOString() }), NOW)).toEqual({ symbol: '○', word: 'Never used', tone: 'neutral' });
    expect(machineSeen(key('a', { createdAt: new Date(NOW - 40 * DAY).toISOString() }), NOW)).toEqual({ symbol: '!', word: 'Never used, created 40 days ago', tone: 'warn' });
  });

  test('a last-seen date that cannot be read counts as never used', () => {
    expect(machineSeen(key('a', { lastUsedAt: 'garbage', createdAt: new Date(NOW - DAY).toISOString() }), NOW)).toEqual({ symbol: '○', word: 'Never used', tone: 'neutral' });
  });
});

describe('overview', () => {
  const seenAgo = (ms: number) => new Date(NOW - ms).toISOString();

  test('recentlySeen: newest first, never-seen last (newest created first), at most the limit', () => {
    const keys = [
      key('old', { lastUsedAt: seenAgo(5 * DAY) }),
      key('never-new', { createdAt: seenAgo(DAY) }),
      key('fresh', { lastUsedAt: seenAgo(MIN) }),
      key('never-old', { createdAt: seenAgo(9 * DAY) }),
      key('ahead', { lastUsedAt: new Date(NOW + 5 * MIN).toISOString() }),
    ];
    expect(recentlySeen(keys, 10).map((k) => k.name)).toEqual(['ahead', 'fresh', 'old', 'never-new', 'never-old']);
    expect(recentlySeen(keys, 2).map((k) => k.name)).toEqual(['ahead', 'fresh']);
    expect(recentlySeen(keys, 0)).toEqual([]);
    expect(recentlySeen([], 5)).toEqual([]);
  });

  test('recentlySeen does not reorder its input, and survives unreadable dates', () => {
    const keys = [key('b', { lastUsedAt: 'garbage', createdAt: 'garbage' }), key('a', { lastUsedAt: 'garbage', createdAt: 'garbage' })];
    expect(recentlySeen(keys).map((k) => k.name)).toEqual(['a', 'b']);
    expect(keys.map((k) => k.name)).toEqual(['b', 'a']);
  });

  test('attention: failed profiles, profiles without credentials, silent machines', () => {
    const rows = [row('gmail', 'a', { status: 'invalid' }), row('gmail', 'b', { status: 'no-creds' }), row('jira', 'c')];
    const keys = [key('quiet', { lastUsedAt: seenAgo(31 * DAY) }), key('busy', { lastUsedAt: seenAgo(MIN) })];
    const a = attention(rows, keys, new Map(), NOW);
    expect(a.failing.map((r) => r.profile)).toEqual(['a']);
    expect(a.noCreds.map((r) => r.profile)).toEqual(['b']);
    expect(a.silent.map((k) => k.name)).toEqual(['quiet']);
  });

  test('attentionParts: singular and plural, each linked to where it can be fixed; nothing when all is well', () => {
    expect(attentionParts({ failing: [row('a', 'b')], noCreds: [], silent: [] })).toEqual([{ text: '1 profile failed its test', href: '#profiles' }]);
    expect(attentionParts({ failing: [row('a', 'b'), row('a', 'c')], noCreds: [row('a', 'd')], silent: [key('x'), key('y')] })).toEqual([
      { text: '2 profiles failed their test', href: '#profiles' },
      { text: '1 profile has no credentials', href: '#profiles' },
      { text: '2 machines silent for 30+ days', href: '#machines' },
    ]);
    expect(attentionParts({ failing: [], noCreds: [row('a', 'd'), row('a', 'e')], silent: [] })[0].text).toBe('2 profiles have no credentials');
    expect(attentionParts({ failing: [], noCreds: [], silent: [] })).toEqual([]);
  });

  test('overviewStatus: failures first, then whether anything was tested', () => {
    const base = { profiles: 12, working: 0, failing: 0, notTested: 12, machines: 1, seenToday: 0, silent: 0 };
    expect(overviewStatus({ ...base, profiles: 0, notTested: 0 }, NOW)).toEqual({ symbol: '○', word: 'No profiles yet', tone: 'neutral' });
    expect(overviewStatus(base, NOW)).toEqual({ symbol: '○', word: 'Not tested in this session', tone: 'neutral' });
    expect(overviewStatus({ ...base, working: 10, failing: 2, notTested: 0, testedAt: NOW - MIN }, NOW)).toEqual({ symbol: '✗', word: '2 of 12 failed', tone: 'bad' });
    expect(overviewStatus({ ...base, working: 12, notTested: 0, testedAt: NOW - 2 * MIN }, NOW)).toEqual({ symbol: '✓', word: 'All 12 working · tested 2 min ago', tone: 'ok' });
    expect(overviewStatus({ ...base, working: 3, notTested: 9, testedAt: NOW - 2 * MIN }, NOW)).toEqual({ symbol: '✓', word: '3 of 12 working · tested 2 min ago', tone: 'ok' });
  });
});

describe('accountShown', () => {
  test('an account that only repeats the name is not shown, whatever its case or spaces', () => {
    expect(accountShown('pal_hexrays', 'pal_hexrays')).toBe('');
    expect(accountShown('plosson@gmail.com', ' Plosson@Gmail.com ')).toBe('');
  });
  test('a missing or blank account shows nothing', () => {
    expect(accountShown('work', undefined)).toBe('');
    expect(accountShown('work', '   ')).toBe('');
  });
  test('an account that only starts like the name is still shown, trimmed', () => {
    expect(accountShown('pal', 'pal@hex-rays.com')).toBe('pal@hex-rays.com');
    expect(accountShown('letschill-srl', '  pierre@letschill.be · LETSCHILL SRL ')).toBe('pierre@letschill.be · LETSCHILL SRL');
  });
  test('an empty profile name never hides a real account', () => {
    expect(accountShown('', 'someone')).toBe('someone');
  });
});

describe('access requests', () => {
  test('scopes read as plain lines: what it can use, then what it can change', () => {
    expect(scopeLines(['profiles:write', 'profiles:manage'])).toEqual([
      'Use all your profiles, now and future, to read and write',
      'Add, reauth and delete profiles',
    ]);
    expect(scopeLines(['profiles:read'])).toEqual(['Use all your profiles, now and future, read-only']);
    // Manage alone still reads every profile, read-only.
    expect(scopeLines(['profiles:manage'])).toEqual(['Use all your profiles, now and future, read-only', 'Add, reauth and delete profiles']);
  });

  test('the replaced machine is named with its creation date, the year only when it differs', () => {
    const now = Date.parse('2026-10-05T12:00:00Z');
    expect(replacementLine({ name: "Pierre's Mac", createdAt: '2026-10-03T09:00:00Z' }, now)).toBe('This replaces “Pierre\'s Mac” (created Oct 3)');
    expect(replacementLine({ name: 'old', createdAt: '2025-12-31T12:00:00Z' }, now)).toBe('This replaces “old” (created Dec 31, 2025)');
  });
});

describe('request limit', () => {
  test('rateLabel', () => {
    expect(rateLabel(null)).toBe('Unlimited');
    expect(rateLabel(600)).toBe('600/min');
    expect(rateLabel(undefined)).toBe('120/min');
  });

  test('readRate', () => {
    expect(readRate('', true)).toEqual({ value: null });
    expect(readRate(' 600 ', false)).toEqual({ value: 600 });
    expect(readRate('0', false)).toEqual({ value: null });
    expect(readRate('1.5', false)).toHaveProperty('error');
    expect(readRate('', false)).toHaveProperty('error');
    expect(readRate('-3', false)).toHaveProperty('error');
    expect(readRate('100001', false)).toHaveProperty('error');
    expect(readRate('100000', false)).toEqual({ value: 100000 });
  });
});

describe('usage', () => {
  const NOW = Date.UTC(2026, 9, 19, 12);

  test('usageDays names the last days in UTC, oldest first, even just after midnight UTC', () => {
    expect(usageDays(NOW, 3)).toEqual(['2026-10-17', '2026-10-18', '2026-10-19']);
    expect(usageDays(Date.UTC(2026, 9, 19, 0, 0, 0, 1), 1)).toEqual(['2026-10-19']);
    expect(usageDays(NOW, 0)).toEqual([]);
  });

  test('usageStacks keeps the top services, folds the rest into one part, and ignores days outside the window', () => {
    const days = ['2026-10-18', '2026-10-19'];
    const { stacks, services, other, max } = usageStacks([
      { day: '2026-10-18', service: 'slack', count: 1 },
      { day: '2026-10-18', service: 'gmail', count: 4 },
      { day: '2026-10-19', service: 'jira', count: 1 },
      { day: '2026-10-19', service: 'github', count: 1 },
      { day: '2026-10-19', service: 'gmail', count: 2 },
      { day: '2026-09-01', service: 'dropbox', count: 99 },
    ], days, 2);
    expect(services).toEqual(['gmail', 'github']);
    expect(other).toBe(true);
    expect(stacks).toEqual([
      { day: '2026-10-18', total: 5, parts: [{ service: 'gmail', count: 4 }, { service: OTHER_SERVICES, count: 1 }] },
      { day: '2026-10-19', total: 4, parts: [{ service: 'gmail', count: 2 }, { service: 'github', count: 1 }, { service: OTHER_SERVICES, count: 1 }] },
    ]);
    expect(max).toBe(5);
  });

  test('usageStacks with nothing in the window is flat, and a negative top shows no service of its own', () => {
    const empty = usageStacks([], ['2026-10-19'], 6);
    expect(empty).toEqual({ stacks: [{ day: '2026-10-19', total: 0, parts: [] }], services: [], other: false, max: 0 });
    const none = usageStacks([{ day: '2026-10-19', service: 'gmail', count: 3 }], ['2026-10-19'], -1);
    expect(none.services).toEqual([]);
    expect(none.stacks[0].parts).toEqual([{ service: OTHER_SERVICES, count: 3 }]);
  });

  test('splitRef splits at the first slash only, and a ref with none is a bare profile', () => {
    expect(splitRef('gmail/work')).toEqual({ service: 'gmail', profile: 'work' });
    expect(splitRef('sql/db/prod')).toEqual({ service: 'sql', profile: 'db/prod' });
    expect(splitRef('/x')).toEqual({ service: '', profile: '/x' });
    expect(splitRef('unknown')).toEqual({ service: '', profile: 'unknown' });
  });

  test('commandService is the first word only when it names a known service', () => {
    const known = ['gmail', 'gdrive'];
    expect(commandService('gmail send', known)).toBe('gmail');
    expect(commandService('gdrive', known)).toBe('gdrive');
    expect(commandService('status', known)).toBeNull();
    expect(commandService('unknown', known)).toBeNull();
    expect(commandService('', known)).toBeNull();
    expect(commandService('constructor', known)).toBeNull();
  });

  test('usageShare never hides a use, never passes 100, and survives empty totals', () => {
    expect(usageShare(1, 1000)).toBe(2);
    expect(usageShare(5, 10)).toBe(50);
    expect(usageShare(20, 10)).toBe(100);
    expect(usageShare(0, 10)).toBe(0);
    expect(usageShare(3, 0)).toBe(0);
    expect(usageShare(Number.NaN, 10)).toBe(0);
  });

  test('failureChip reads <1% for a few failures among many, and stays quiet for none or bad input', () => {
    expect(failureChip(0, 10)).toEqual({ tone: 'quiet', word: 'No failures', percent: '0%' });
    expect(failureChip(1, 1000)).toEqual({ tone: 'bad', word: '1 failed · <1%', percent: '<1%' });
    expect(failureChip(3, 3)).toEqual({ tone: 'bad', word: '3 failed · 100%', percent: '100%' });
    expect(failureChip(1, 0)).toEqual({ tone: 'quiet', word: 'No failures', percent: '0%' });
  });

  test('chartColours keeps brand colours apart, and gives a palette slot to a repeat or to none', () => {
    const brand: Record<string, string> = { gmail: '#EA4335', gdrive: '#4285F4', gcal: '#4285f4', github: '' };
    expect(chartColours(['gdrive', 'gmail', 'gcal', 'github', 'mystery'], (s) => brand[s] ?? '', 2)).toEqual([
      { colour: '#4285f4' }, { colour: '#ea4335' }, { slot: 0 }, { slot: 1 }, { slot: 0 },
    ]);
    expect(chartColours(['github'], () => '', 0)).toEqual([{ slot: 0 }]);
    expect(chartColours([], () => '#000000', 6)).toEqual([]);
  });
});

describe('passkey helpers', () => {
  const bytes = (...n: number[]) => new Uint8Array(n);

  test('base64url round-trips empty, short, long and every byte value, with no padding', () => {
    for (const n of [0, 1, 2, 3, 255]) {
      const data = Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) % 256);
      const text = toBase64url(data);
      expect(text).toMatch(/^[A-Za-z0-9_-]*$/);
      expect([...fromBase64url(text)]).toEqual([...data]);
    }
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect([...fromBase64url(toBase64url(all))]).toEqual([...all]);
    expect(toBase64url(bytes(251, 255, 254))).toBe('-__-');
    expect(toBase64url(bytes(1).buffer)).toBe('AQ');
  });

  test('fromBase64url refuses standard-alphabet characters, padding, spaces and impossible lengths', () => {
    for (const bad of ['+/+/', 'a+b', 'a/b', 'AQ==', 'AQ=', 'A Q', ' AQ', 'AQ\n', 'A', 'AQEBA', 'é']) {
      expect(() => fromBase64url(bad)).toThrow();
    }
    expect(fromBase64url('').length).toBe(0);
  });

  test('creationOptionsFromJSON decodes challenge, user.id and excluded ids only', () => {
    const out = creationOptionsFromJSON({
      rp: { id: 'hub.example', name: 'agentio' },
      challenge: 'AQID',
      user: { id: 'BAUG', name: 'owner', displayName: 'agentio owner' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      excludeCredentials: [{ id: 'Bw', type: 'public-key', transports: ['internal'] }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      extensions: { prf: {} },
    });
    expect([...out.challenge]).toEqual([1, 2, 3]);
    expect([...out.user.id]).toEqual([4, 5, 6]);
    expect(out.user.name).toBe('owner');
    expect([...required(out.excludeCredentials)[0].id]).toEqual([7]);
    expect(required(out.excludeCredentials)[0].transports).toEqual(['internal']);
    expect(out.rp).toEqual({ id: 'hub.example', name: 'agentio' });
    expect(out.extensions).toEqual({ prf: {} });
    expect(creationOptionsFromJSON({ challenge: 'AQ', user: { id: 'AQ' } }).excludeCredentials).toBeUndefined();
  });

  test('creationOptionsFromJSON decodes the PRF eval salt to bytes and keeps the other extensions', () => {
    const json = { challenge: 'AQ', user: { id: 'AQ' }, extensions: { credProps: true, prf: { eval: { first: 'AwQF' } } } };
    const out = creationOptionsFromJSON(json);
    expect(required(out.extensions?.prf?.eval).first).toBeInstanceOf(Uint8Array);
    expect([...required(out.extensions?.prf?.eval).first]).toEqual([3, 4, 5]);
    expect(out.extensions?.credProps).toBe(true);
    // The hub's JSON is not changed under it.
    expect(json.extensions.prf.eval.first).toBe('AwQF');
  });

  test('creationOptionsFromJSON refuses a PRF salt that is not base64url', () => {
    for (const first of ['A+Q=', 'AQ==', 'a b', '***', 'a', 42, null]) {
      expect(() => creationOptionsFromJSON({ challenge: 'AQ', user: { id: 'AQ' }, extensions: { prf: { eval: { first: first as string } } } })).toThrow();
    }
  });

  test('requestOptionsFromJSON decodes challenge, ids and every PRF salt, including evalByCredential', () => {
    const out = requestOptionsFromJSON({
      rpId: 'hub.example',
      challenge: 'AQID',
      userVerification: 'required',
      allowCredentials: [{ id: 'AQ', type: 'public-key' }, { id: 'Ag', type: 'public-key' }],
      extensions: { prf: { eval: { first: 'Aw' }, evalByCredential: { AQ: { first: 'BA' }, Ag: { first: 'BQ', second: 'Bg' } } } },
    });
    expect([...out.challenge]).toEqual([1, 2, 3]);
    expect(required(out.allowCredentials).map((c) => [...c.id])).toEqual([[1], [2]]);
    expect([...required(out.extensions?.prf?.eval).first]).toEqual([3]);
    expect([...required(out.extensions?.prf?.evalByCredential).AQ.first]).toEqual([4]);
    expect([...required(out.extensions?.prf?.evalByCredential).Ag.second]).toEqual([6]);
    expect(out.rpId).toBe('hub.example');
    expect(out.userVerification).toBe('required');
    expect(requestOptionsFromJSON({ challenge: 'AQ' }).allowCredentials).toBeUndefined();
    expect(() => requestOptionsFromJSON({ challenge: 'A+Q=' })).toThrow();
  });

  test('credentialToJSON encodes buffers, keeps PRF results as base64url and never emits an ArrayBuffer', () => {
    const buf = (...n: number[]) => new Uint8Array(n).buffer;
    const assertion = {
      id: 'AQ', type: 'public-key', rawId: buf(1), authenticatorAttachment: 'platform',
      response: { clientDataJSON: buf(2), authenticatorData: buf(3), signature: buf(4), userHandle: buf(5) },
      getClientExtensionResults: () => ({ prf: { results: { first: buf(251, 255, 254) } }, other: buf(9) }),
    };
    const json = credentialToJSON(assertion);
    expect(json).toEqual({
      id: 'AQ', rawId: 'AQ', type: 'public-key', authenticatorAttachment: 'platform',
      response: { clientDataJSON: 'Ag', authenticatorData: 'Aw', signature: 'BA', userHandle: 'BQ' },
      clientExtensionResults: { prf: { results: { first: '-__-' } } },
    });
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);

    const attestation = {
      id: 'AQ', type: 'public-key', rawId: buf(1),
      response: { clientDataJSON: buf(2), attestationObject: buf(6), getTransports: () => ['internal', 'hybrid'] },
      getClientExtensionResults: () => ({ prf: { enabled: true } }),
    };
    expect(credentialToJSON(attestation)).toEqual({
      id: 'AQ', rawId: 'AQ', type: 'public-key',
      response: { clientDataJSON: 'Ag', attestationObject: 'Bg', transports: ['internal', 'hybrid'] },
      clientExtensionResults: { prf: { enabled: true } },
    });

    const bare = { id: 'AQ', type: 'public-key', rawId: buf(1), response: { clientDataJSON: buf(2), authenticatorData: buf(3), signature: buf(4), userHandle: null }, getClientExtensionResults: () => ({}) };
    const out = credentialToJSON(bare);
    expect(out.response.userHandle).toBeUndefined();
    expect(out.clientExtensionResults).toEqual({});
  });

  test('passkeyNameGuess names the device and browser, and falls back', () => {
    const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15';
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
    const win = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
    const edge = `${win} Edg/124.0.0.0`;
    const firefox = 'Mozilla/5.0 (X11; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0';
    const macChrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
    expect(passkeyNameGuess(mac)).toBe('Mac · Safari');
    expect(passkeyNameGuess(iphone)).toBe('iPhone · Safari');
    expect(passkeyNameGuess(win)).toBe('Windows · Chrome');
    expect(passkeyNameGuess(macChrome)).toBe('Mac · Chrome');
    expect(passkeyNameGuess(edge)).toBe('Windows · Edge');
    expect(passkeyNameGuess(firefox)).toBe('Linux · Firefox');
    expect(passkeyNameGuess('')).toBe('This device');
    expect(passkeyNameGuess('curl/8.0')).toBe('This device');
  });
});

describe('passkey sign-in for the AgentIO app', () => {
  const CHALLENGE = `${'A'.repeat(20)}-_${'z9'.repeat(10)}Q`;
  const STATE = 'abcdefghij_-0123456789';
  const CODE = `${'c'.repeat(42)}_`;
  const VERIFIER = `${'v'.repeat(41)}-0`;
  const hash = (c: string = CHALLENGE, s: string = STATE) => `#passkey-handoff?challenge=${c}&state=${s}`;
  const FAILED = { error: 'The AgentIO app could not sign in with a passkey.' };

  test('the fixtures have the lengths the app uses', () => {
    expect([CHALLENGE.length, STATE.length, CODE.length, VERIFIER.length]).toEqual([43, 22, 43, 43]);
  });

  test('parseHandoffHash takes exactly the hash the app opens', () => {
    expect(parseHandoffHash(hash())).toEqual({ challenge: CHALLENGE, state: STATE });
  });

  test('parseHandoffHash refuses wrong lengths, the standard alphabet, padding and escapes', () => {
    const c = CHALLENGE;
    const s = STATE;
    const bad = [
      hash(c.slice(1)), hash(`${c}A`), hash(c, s.slice(1)), hash(c, `${s}A`), hash('', s), hash(c, ''),
      hash(`${c.slice(1)}+`), hash(`${c.slice(1)}/`), hash(`${c.slice(1)}=`), hash(c, `${s.slice(1)}+`),
      hash(c, `${s.slice(1)}/`), hash(c, `${s.slice(1)}=`), hash(`${c.slice(3)}%41`), hash(c, `${s.slice(3)}%41`),
      hash(`${c.slice(1)} `), hash(c, `${s.slice(1)}.`), hash(`${c.slice(1)}é`),
    ];
    for (const h of bad) expect([h, parseHandoffHash(h)]).toEqual([h, null]);
  });

  test('parseHandoffHash refuses missing, extra, duplicated and reordered parameters', () => {
    const bad = [
      `#passkey-handoff?challenge=${CHALLENGE}`,
      `#passkey-handoff?state=${STATE}`,
      '#passkey-handoff',
      '#passkey-handoff?',
      `${hash()}&x=1`,
      `${hash()}&`,
      `${hash()}&state=${STATE}`,
      `#passkey-handoff?challenge=${CHALLENGE}&challenge=${CHALLENGE}&state=${STATE}`,
      `#passkey-handoff?state=${STATE}&challenge=${CHALLENGE}`,
      `#passkey-handoff?x=1&challenge=${CHALLENGE}&state=${STATE}`,
      `#passkey-handoff?challenge=${CHALLENGE}&&state=${STATE}`,
      `#passkey-handoff?Challenge=${CHALLENGE}&state=${STATE}`,
      `#passkey-handoff?challenge=${CHALLENGE};state=${STATE}`,
      `${hash()}#more`,
    ];
    for (const h of bad) expect([h, parseHandoffHash(h)]).toEqual([h, null]);
  });

  test('parseHandoffHash refuses anything that is not that hash', () => {
    const bad: unknown[] = [
      hash().slice(1), `/ui${hash()}`, `#/passkey-handoff?challenge=${CHALLENGE}&state=${STATE}`,
      `#passkey-handoffx?challenge=${CHALLENGE}&state=${STATE}`, `#passkey-handoff&challenge=${CHALLENGE}&state=${STATE}`,
      `##passkey-handoff?challenge=${CHALLENGE}&state=${STATE}`, ` ${hash()}`, `${hash()} `, `${hash()}\n`,
      '#settings', '', null, undefined, 42, { toString: () => hash() }, [hash()],
    ];
    for (const h of bad) expect([h, parseHandoffHash(h as string)]).toEqual([h, null]);
  });

  test('handoffCallback builds exactly the two URLs the app accepts', () => {
    expect(handoffCallback({ code: CODE }, STATE)).toBe(`agentio-companion://passkey?code=${CODE}&state=${STATE}`);
    expect(handoffCallback({ error: 'cancelled' }, STATE)).toBe(`agentio-companion://passkey?error=cancelled&state=${STATE}`);
    const url = new URL(required(handoffCallback({ code: CODE }, STATE)));
    expect([url.protocol, url.host, url.hash, [...url.searchParams.keys()]]).toEqual(['agentio-companion:', 'passkey', '', ['code', 'state']]);
    expect(Object.fromEntries(url.searchParams)).toEqual({ code: CODE, state: STATE });
  });

  test('handoffCallback gives no URL for a state that is not 22 characters of base64url', () => {
    const bad: unknown[] = [STATE.slice(1), `${STATE}A`, '', `${STATE.slice(1)}+`, `${STATE.slice(1)}=`, `${STATE.slice(1)}#`,
      `${STATE}&code=${CODE}`, `${STATE.slice(2)}%26`, null, undefined, 22, [STATE], { toString: () => STATE }];
    for (const state of bad) {
      expect([state, handoffCallback({ code: CODE }, state as string)]).toEqual([state, null]);
      expect([state, handoffCallback({ error: 'cancelled' }, state as string)]).toEqual([state, null]);
    }
  });

  test('handoffCallback gives no URL for a code that is not 43 characters of base64url', () => {
    const bad: unknown[] = [CODE.slice(1), `${CODE}A`, '', `${CODE.slice(1)}+`, `${CODE.slice(1)}/`, `${CODE.slice(1)}=`,
      `${CODE.slice(13)}&state=${STATE.slice(0, 3)}`, `${CODE.slice(1)}#`, `${CODE.slice(1)}\n`, null, undefined, 43, [CODE]];
    for (const code of bad) expect([code, handoffCallback({ code: code as string }, STATE)]).toEqual([code, null]);
  });

  test('handoffCallback gives no URL for any error but cancelled, a mix of both, or no result', () => {
    const bad: unknown[] = [
      { error: 'Cancelled' }, { error: 'cancelled&code=x' }, { error: '' }, { error: 'denied' }, { error: true },
      { code: CODE, error: 'cancelled' }, { code: CODE, extra: 1 }, { error: 'cancelled', state: STATE }, {}, null, undefined, CODE,
    ];
    for (const result of bad) expect([result, handoffCallback(result as Parameters<typeof handoffCallback>[0], STATE)]).toEqual([result, null]);
  });

  test('handoffCallback never emits anything but the two shapes, whatever it is given', () => {
    const pieces = ['', 'A', '+', '/', '=', '&', '?', '#', '%', 'code=', 'state=', 'error=cancelled', CODE, STATE, 'cancelled'];
    const shapes = [/^agentio-companion:\/\/passkey\?code=[A-Za-z0-9_-]{43}&state=[A-Za-z0-9_-]{22}$/, /^agentio-companion:\/\/passkey\?error=cancelled&state=[A-Za-z0-9_-]{22}$/];
    let urls = 0;
    for (const a of pieces) for (const b of pieces) for (const c of pieces) {
      for (const result of [{ code: a + b }, { error: b + c }, { code: a, error: c }]) {
        const out = handoffCallback(result as Parameters<typeof handoffCallback>[0], b + c);
        if (out === null) continue;
        urls++;
        expect(shapes.some((shape) => shape.test(out))).toBe(true);
      }
    }
    expect(urls).toBeGreaterThan(0);
  });

  test('parseBridgeReply reads the three replies the app sends', () => {
    expect(parseBridgeReply(JSON.stringify({ code: CODE, verifier: VERIFIER }))).toEqual({ code: CODE, verifier: VERIFIER });
    expect(parseBridgeReply('{"cancelled":true}')).toEqual({ cancelled: true });
    expect(parseBridgeReply('{"error":"Another passkey sign-in is already open."}')).toEqual({ error: 'Another passkey sign-in is already open.' });
  });

  test('parseBridgeReply treats anything that is not a JSON string as an error, never a success', () => {
    const bad: unknown[] = [{ code: CODE, verifier: VERIFIER }, null, undefined, 42, true, [JSON.stringify({ code: CODE, verifier: VERIFIER })],
      '', 'not json', '{', 'null', '[]', '42', '"text"', 'true'];
    for (const reply of bad) expect([reply, parseBridgeReply(reply)]).toEqual([reply, FAILED]);
  });

  test('parseBridgeReply refuses a code or verifier of the wrong shape and any mixed or extra field', () => {
    const bad = [
      {}, { code: CODE }, { verifier: VERIFIER }, { code: CODE.slice(1), verifier: VERIFIER }, { code: CODE, verifier: `${VERIFIER}A` },
      { code: `${CODE.slice(1)}+`, verifier: VERIFIER }, { code: CODE, verifier: `${VERIFIER.slice(1)}=` }, { code: 43, verifier: VERIFIER },
      { code: CODE, verifier: VERIFIER, cancelled: true }, { code: CODE, verifier: VERIFIER, extra: 1 }, { code: CODE, verifier: VERIFIER, error: 'x' },
      { cancelled: 'true' }, { cancelled: false }, { cancelled: 1 }, { cancelled: true, error: 'x' }, { cancelled: true, code: CODE },
      { error: '' }, { error: '   ' }, { error: 42 }, { error: null }, { error: 'x'.repeat(201) }, { error: 'x', code: CODE },
    ];
    for (const body of bad) expect([body, parseBridgeReply(JSON.stringify(body))]).toEqual([body, FAILED]);
  });

  test('parseBridgeReply keeps a short error of the app, trimmed', () => {
    expect(parseBridgeReply(JSON.stringify({ error: '  The sheet failed.  ' }))).toEqual({ error: 'The sheet failed.' });
    expect(parseBridgeReply(JSON.stringify({ error: 'x'.repeat(200) }))).toEqual({ error: 'x'.repeat(200) });
  });
});
