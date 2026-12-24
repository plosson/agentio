// Profiles: the list grouped by service, one profile with its fix, and adding one.

// The link, shown in full until space runs out, then cut with an ellipsis; the title holds the rest.
const linkOut = (r) => (r.url && /^https?:\/\//i.test(r.url)
  ? html`<a class="ext" href="${r.url}" target="_blank" rel="noopener noreferrer" title="${r.url}"><span class="clip">${linkLabel(r.url)}</span><span aria-hidden="true">↗</span></a>`
  : '');

/** Nothing chosen yet: the list is beside this (or, on a narrow window, instead of it). */
VIEWS.profiles = () => html`
  ${pageHead({ title: 'Profiles', count: state.rows.length })}
  ${state.rows.length
    ? emptyState('Choose a profile in the list to see it here.')
    : emptyState('No profiles yet. Profiles are added from a terminal on the hub.', html`<a class="button" href="#add">See how to add one</a>`)}`;

/** The list pane: profiles grouped by service, problems first in each group. */
LISTS.profiles = (route) => {
  const visible = filteredRows(state.rows);
  const current = route.view === 'profile' ? route.ref : '';
  const actions = html`<div class="tools">
    <button class="icon-button" type="button" data-action="test-all" title="Test all" aria-label="Test all" ${state.rows.length ? '' : raw('disabled')}>${glyph('reload')}</button>
    <a class="icon-button" href="#add" title="Add a profile" aria-label="Add a profile">${glyph('add')}</a></div>`;
  const head = pageHead({ title: 'Profiles', actions });
  if (state.rows.length === 0) return html`${head}${emptyState('No profiles yet.', html`<a class="button" href="#add">See how to add one</a>`)}`;
  return html`${head}${filterBox(visible.length, state.rows.length)}
    ${visible.length === 0 ? noMatch() : groupProfiles(visible, displayName).map((g) => html`
      <h2 class="group-name">${g.name}${mcpOf(g.service) ? html` <span class="badge" title="An MCP server added with agentio mcp add">MCP</span>` : ''}</h2>
      <ul class="rows" aria-label="${g.name}">${problemsFirst(g.rows, state.results).map((r) => {
        const ref = refOf(r);
        return listItem({
          href: routeHash({ view: 'profile', ref }),
          current: ref === current,
          menuRef: ref,
          lead: tile(r.service),
          dot: statusWord(effectiveStatus(r, state.results).status, isSession(r.service)),
          title: r.profile,
          message: html`${accountShown(r.profile, r.account) ? r.account : displayName(r.service)}${r.readOnly ? ' · Read-only' : ''}`,
        });
      })}</ul>`)}`;
};

/** What agents read about the profile in every list, editable in place like the name. */
function descriptionSection(r, ref) {
  const key = `description:${ref}`;
  const editing = state.ui.renaming === key;
  const intro = html`<p class="muted small">Agents see this next to the profile’s name, to choose the right profile.</p>`;
  if (editing) {
    return html`<h2>Description</h2>${intro}
      <form class="inline-edit plain" data-submit="describe-profile" data-key="${key}" novalidate>
        <label class="sr-only" for="description-input">Description</label>
        <input class="input" id="description-input" name="description" value="${state.ui.renameDraft ?? r.description ?? ''}" data-input="rename"
          maxlength="300" placeholder="Work mail; use it for anything about customers" autocomplete="off"
          ${state.ui.renameError ? raw('aria-invalid="true" aria-describedby="description-error"') : ''}>
        <button class="button">Save</button>
        <button type="button" class="button link" data-action="cancel-rename">Cancel</button>
        ${state.ui.renameError ? html`<span class="field-error" id="description-error" role="alert">✗ ${state.ui.renameError}</span>` : ''}
      </form>`;
  }
  const edit = html`<button type="button" class="button link" data-action="start-rename" data-key="${key}" data-focus="description-input">${r.description ? 'Edit' : 'Add a description'}</button>`;
  return html`<h2>Description</h2>
    ${r.description ? html`<p class="description">${r.description}</p>` : intro}
    <div class="actions">${edit}</div>`;
}

/** For a profile of an MCP server: where the server is, what its tools allow, and how to fetch them again. */
function mcpSection(r) {
  const m = mcpOf(r.service);
  if (!m) return '';
  const fetched = m.fetchedAt ? relativeTime(m.fetchedAt, Date.now()) : '';
  return html`<h2>MCP server</h2>
    <p class="note">${linkOut({ url: m.url })}</p>
    <p>${plural(m.tools, 'tool')}: ${m.tools - m.write} read, ${m.write} write.${fetched ? ` The list was fetched ${fetched}.` : ''}</p>
    ${m.held.length
      ? html`<p class="status bad"><span aria-hidden="true">!</span> ${plural(m.held.length, 'tool')} now ${m.held.length === 1 ? 'claims' : 'claim'} to be read-only, and ${m.held.length === 1 ? 'stays' : 'stay'} write until you accept the change: <span class="mono">${m.held.join(', ')}</span></p>
        <p>To accept it, run this on the hub:</p>${command(mcpRefreshCommand(r.service, r.profile, true))}`
      : ''}
    <p class="muted small">The server can add, change or remove tools. To fetch the list again, run this on the hub:</p>
    ${command(mcpRefreshCommand(r.service, r.profile))}`;
}

VIEWS.profile = (route) => {
  const r = rowByRef(route.ref);
  if (!r) return systemPage({ title: 'Not found', why: 'This profile was removed or renamed.', action: html`<a class="button" href="#profiles">Back to profiles</a>` });
  const now = Date.now();
  const st = effectiveStatus(r, state.results);
  const ref = refOf(r);
  const users = machinesUsing(state.keys, r);
  const fix = fixCommand(r.service, r.profile, Boolean(PLUGIN_METADATA[r.service]?.reauth));
  const sw = statusWord(st.status, isSession(r.service));
  const second = `${sw.symbol} ${sw.word}${st.status === 'ok' && st.at ? ` · tested ${relativeTime(st.at, now)}` : ''}`;
  const inApp = canReauthInApp(r.service);
  const signInAgain = html`<button class="button primary" data-action="reauth-in-app" data-ref="${ref}">Sign in again</button>`;
  const testing = st.status === 'testing';
  const testButton = (label) => html`<button class="button" data-action="test-one" data-ref="${ref}" ${testing ? raw('disabled') : ''}>${label}</button>`;

  const next = st.status === 'invalid'
    ? html`<p class="status bad mt-16"><span aria-hidden="true">✗</span> The last test failed: <span class="mono">${st.detail || 'no details were given'}</span></p>
        ${inApp ? html`<div class="actions">${signInAgain}${testButton('Test again')}</div>`
          : html`<p>To fix it, run this on the hub, then test again.</p>${command(fix)}<div class="actions">${testButton('Test again')}</div>`}`
    : st.status === 'no-creds'
      ? (inApp
        ? html`<p class="mt-16">This profile has no credentials yet.</p><div class="actions">${signInAgain}${testButton('Test')}</div>`
        : html`<p class="mt-16">This profile has no credentials yet. Run this on the hub, then test it.</p>${command(fix)}<div class="actions">${testButton('Test')}</div>`)
      : html`<div class="actions">${testButton(testing ? 'Testing…' : 'Test')}</div>`;

  return html`
    ${pageHead({ path: [{ href: '#profiles', label: 'Profiles' }, { label: displayName(r.service) }], title: r.profile, rename: { key: `profile:${ref}`, submit: 'rename-profile' } })}
    <div class="columns">
      <section>
        <div class="lead-panel">${tile(r.service, 'lg')}${displayPanel('Signed in as', r.account || (r.url && !r.serviceUrl ? linkLabel(r.url) : r.profile), second)}</div>
        ${r.url && /^https?:\/\//i.test(r.url) ? html`<p class="note">${linkOut(r)}</p>` : ''}
        ${r.info && r.info !== r.account ? html`<p class="note">${r.info}</p>` : ''}
        ${next}
        ${mcpSection(r)}
      </section>
      <section>
        ${descriptionSection(r, ref)}
        <h2>Used by</h2>
        ${users.length
          ? html`<ul class="list">${users.map((u) => {
              const lvl = accessLevel(u.key, r);
              return listItem({ href: routeHash({ view: 'machine', id: u.key.id }), title: u.key.name, message: lvl.reason ? `${lvl.level}, ${lvl.reason}` : lvl.level });
            })}</ul>`
          : emptyState('No machine can use it. Give access from a machine’s page.')}
        <h2>Access</h2>
        ${r.readOnly
          ? html`<p><b>Read-only.</b> Machines can read through it but never change anything. To allow writes, run this on the hub:</p>
              ${command(allowWritesCommand(r.service, r.profile))}
              <p class="muted small">If it was signed in with read-only permissions, sign in again instead.</p>`
          : html`<p><b>Can write.</b> Machines that aren’t read-only can change things through it.</p>`}
        <h2>Danger zone</h2>
        <div class="actions"><button class="button danger" data-action="delete-profile" data-ref="${ref}">Delete profile…</button></div>
      </section>
    </div>`;
};

VIEWS.add = () => {
  const services = addableServices()
    .sort((a, b) => displayName(a).localeCompare(displayName(b)));
  const query = state.ui.serviceFilter || '';
  const shown = services.filter((id) => matchesService(id, query, displayName));
  const picked = state.ui.addService && services.includes(state.ui.addService) ? state.ui.addService : null;
  return html`
    ${pageHead({ path: [{ href: '#profiles', label: 'Profiles' }], title: 'Add a profile' })}
    <div class="readable">
      <p class="muted">Profiles are added from a terminal on the hub. Choose the service to get the command.</p>
      ${picked ? html`<section class="mb-24"><h2>${displayName(picked)}: run this on the hub</h2>
        ${command(addCommand(picked))}
        <div class="actions"><button class="button" data-action="check-again">Check again</button>
          <button class="button link" data-action="pick-service" data-service="">Choose another service</button></div></section>` : ''}
      <input type="search" id="service-filter" class="input" data-input="service-filter" value="${query}"
        placeholder="Filter services" aria-label="Filter services" autocomplete="off" spellcheck="false">
      ${shown.length === 0
        ? html`<div class="mt-16">${emptyState(html`No service matches “${query}”.`)}</div>`
        : html`<ul class="list mt-16">${shown.map((id) => html`<li><button type="button" class="item no-dot ${id === picked ? 'chosen' : ''}"
            data-action="pick-service" data-service="${id}" aria-pressed="${id === picked ? 'true' : 'false'}">
            <span class="svc">${icon(id)}<span class="item-title">${displayName(id)}</span>${mcpOf(id) ? html` <span class="badge">MCP</span>` : ''}</span></button></li>`)}</ul>`}
      ${mcpServerSection()}
    </div>`;
};

/** Any other server that speaks MCP: the command that turns it into an agentio service, built as it is typed. */
function mcpServerSection() {
  const name = state.ui.mcpName || '';
  const url = state.ui.mcpUrl || '';
  const badName = name.trim() !== '' && !MCP_CMD_PATTERN.test(name.trim());
  return html`<section class="mt-24 mcp-server">
    <h2>Another MCP server</h2>
    <p class="muted">Any server that speaks MCP over HTTP becomes an agentio service, with its tools as commands.</p>
    <label class="text" for="mcp-name">Name</label>
    <input class="input" id="mcp-name" data-input="mcp-name" value="${name}" placeholder="linear" autocomplete="off" spellcheck="false"
      ${badName ? raw('aria-invalid="true" aria-describedby="mcp-name-error"') : ''}>
    ${badName ? html`<span class="field-error" id="mcp-name-error" role="alert">✗ Lowercase letters, digits and dashes, starting with a letter.</span>` : ''}
    <label class="text" for="mcp-url">Server URL</label>
    <input class="input" id="mcp-url" data-input="mcp-url" value="${url}" placeholder="https://mcp.linear.app/mcp" autocomplete="off" spellcheck="false" inputmode="url">
    ${badName ? '' : html`<p class="mt-16">Then run this on the hub:</p>${command(mcpServerAddCommand(name, url))}`}
  </section>`;
}

/**
 * Inside the app, the right-click menu of a profile row, which the app shows as a native menu:
 * `{ id, title }` items and `'-'` separators. Null in a browser, in an app without the call,
 * or for a profile that is gone: the usual menu shows then.
 */
export function profileMenu(ref) {
  const r = rowByRef(ref);
  if (!r || typeof window.agentioCompanion?.contextMenu !== 'function') return null;
  return [
    { id: 'test', title: 'Test' },
    ...(canReauthInApp(r.service) ? [{ id: 'sign-in-again', title: 'Sign In Again' }] : []),
    { id: 'rename', title: 'Rename…' },
    { id: 'copy-name', title: 'Copy Profile Name' },
    '-',
    { id: 'delete', title: 'Delete Profile…' },
  ];
}

/** What each item of `profileMenu` does: the page's own actions, for the row's profile. */
export const PROFILE_MENU = {
  test: (ref) => testProfiles([ref]),
  'sign-in-again': (ref) => ACTIONS['reauth-in-app']({ dataset: { ref } }),
  // Renaming happens on the profile's page: open it first, then start (a page change ends any rename).
  rename: (ref) => {
    const start = () => ACTIONS['start-rename']({ dataset: { key: `profile:${ref}` } });
    const hash = routeHash({ view: 'profile', ref });
    if (location.hash === hash) { start(); return; }
    addEventListener('hashchange', start, { once: true });
    location.hash = hash;
  },
  'copy-name': (ref) => copyText(ref),
  delete: (ref) => ACTIONS['delete-profile']({ dataset: { ref } }),
};

ACTIONS['test-all'] = () => testProfiles(allRefs());
ACTIONS['test-one'] = (el) => testProfiles([el.dataset.ref]);

ACTIONS['pick-service'] = (el) => {
  if (el.dataset.service && addInApp(el.dataset.service)) return;
  state.ui.addService = el.dataset.service || null;
  render();
  main.scrollTo(0, 0);
};

INPUTS['service-filter'] = (input) => { state.ui.serviceFilter = input.value; render(); };
INPUTS['mcp-name'] = (input) => { state.ui.mcpName = input.value; render(); };
INPUTS['mcp-url'] = (input) => { state.ui.mcpUrl = input.value; render(); };

/** Reloads the profiles after a command on the hub, and says what is new. */
ACTIONS['check-again'] = async () => {
  const before = new Set(allRefs());
  if (!(await loadAll())) return;
  const added = allRefs().filter((ref) => !before.has(ref));
  render();
  toast(added.length ? `Added ${added.join(', ')}` : 'No new profile yet.');
};

SUBMITS['rename-profile'] = async (form) => {
  const ref = form.dataset.key.slice('profile:'.length);
  const r = rowByRef(ref);
  const name = form.elements.name.value.trim();
  if (!r || name === r.profile) { ACTIONS['cancel-rename'](); return; }
  state.ui.renameDraft = name;
  if (!name) { state.ui.renameError = 'Give the profile a name.'; render(); return; }
  const res = await api(`/ui/api/profiles/${refPath(ref)}`, { method: 'PATCH', body: JSON.stringify({ name }) });
  if (res.lost) return;
  if (!res.ok) { state.ui.renameError = res.error; render(); return; }
  const result = state.results.get(ref);
  state.results.delete(ref);
  if (result) state.results.set(`${r.service}/${name}`, result);
  state.ui.renaming = null;
  state.ui.renameError = '';
  state.ui.renameDraft = undefined;
  await loadAll();
  toast(`Renamed to ${name}`);
  go({ view: 'profile', ref: `${r.service}/${name}` });
};

SUBMITS['describe-profile'] = async (form) => {
  const ref = form.dataset.key.slice('description:'.length);
  const r = rowByRef(ref);
  const description = form.elements.description.value.trim();
  if (!r || description === (r.description ?? '')) { ACTIONS['cancel-rename'](); return; }
  state.ui.renameDraft = description;
  const res = await api(`/ui/api/profiles/${refPath(ref)}`, { method: 'PATCH', body: JSON.stringify({ description }) });
  if (res.lost) return;
  if (!res.ok) { state.ui.renameError = res.error; render(); return; }
  state.ui.renaming = null;
  state.ui.renameError = '';
  state.ui.renameDraft = undefined;
  await loadAll();
  render();
  toast(description ? 'Description saved' : 'Description removed');
};

ACTIONS['delete-profile'] = async (el) => {
  const ref = el.dataset.ref;
  const r = rowByRef(ref);
  if (!r) return;
  const users = machinesUsing(state.keys, r).length;
  const ok = await confirmDialog({
    title: `Delete ${ref}?`,
    body: `Its credentials are removed from the vault${users ? ` and ${plural(users, 'machine')} lose${users === 1 ? 's' : ''} access to it` : ''}. This can't be undone; to get it back, add it again on the hub.`,
    action: 'Delete profile',
  });
  if (!ok) return;
  const res = await api(`/ui/api/profiles/${refPath(ref)}`, { method: 'DELETE' });
  if (res.lost) return;
  if (!res.ok) { toast(res.error, 'error'); return; }
  state.results.delete(ref);
  await loadAll();
  toast(`Deleted ${ref}`);
  go({ view: 'profiles' });
};
