// Settings: this hub, the browser session, passkeys, and locking the vault.

/**
 * The Passkeys section: the list, the add form, and who is paged when the hub restarts locked. Inside the
 * AgentIO app passkeys are added in a browser: the app's web view cannot make one.
 */
function passkeysSection() {
  const data = state.passkeys;
  if (!data || data === 'error') {
    if (data === undefined) loadPasskeys();
    return html`<h2>Passkeys</h2><p>${data === 'error' ? 'The passkeys could not be loaded.' : 'Loading…'}</p>`;
  }
  const now = Date.now();
  const pagers = state.rows.filter((r) => r.service === 'pagerio').map((r) => r.profile);
  const chosen = data.notify ? data.notify.profile : '';
  if (chosen && !pagers.includes(chosen)) pagers.push(chosen);
  return html`<h2>Passkeys</h2>
    <p>Unlock the vault or sign in with Face ID, Touch ID or a password manager instead of typing the passphrase.</p>
    ${data.passkeys.length ? html`<ul class="list">${data.passkeys.map((p) => html`<li><div class="setting">
      <span class="text"><span class="item-title">${p.name}</span>
        <span class="item-meta">added ${shortDate(Date.parse(p.createdAt), now)} · last used ${relativeTime(p.lastUsedAt, now)}</span></span>
      <button class="button danger" data-action="remove-passkey" data-id="${p.id}" data-name="${p.name}">Remove</button></div></li>`)}</ul>` : html`<p class="note">No passkeys yet.</p>`}
    ${isIpHost(location.hostname) ? html`<p class="note">Passkeys need the hub's host name. Open it by name, not by IP address, to add one.</p>`
      : window.agentioCompanion ? html`<p class="note">Add passkeys in your browser: <a href="${location.origin}/ui" target="_blank" rel="noopener noreferrer">${location.origin}/ui</a></p>`
      : window.PublicKeyCredential ? html`<form data-submit="add-passkey" novalidate>
      <h3>Add a passkey</h3>
      <label class="form-field"><span class="label">Name</span>
        <input class="input" name="name" id="passkey-name" maxlength="64" value="${passkeyNameGuess(navigator.userAgent)}" autocomplete="off"></label>
      <label class="form-field"><span class="label">Passphrase</span>
        <input class="input" type="password" name="passphrase" id="passkey-passphrase" autocomplete="current-password" aria-describedby="passkey-error"></label>
      <span id="passkey-error" class="field-error" role="alert" hidden></span>
      <p class="note">Use iCloud Keychain, Google Password Manager or a security key. If a password manager extension opens instead and fails, choose its “Use a different passkey” option.</p>
      <div class="actions"><button class="button primary" id="passkey-add">Add a passkey</button></div>
    </form>` : html`<p class="note">This browser can't make passkeys.</p>`}
    <h3>When the hub restarts locked</h3>
    ${pagers.length ? html`<label class="form-field"><span class="label">Page me with</span>
      <select class="input" data-change="passkey-notify" aria-label="Pocket Pager profile to page">
        <option value="" ${chosen ? '' : raw('selected')}>Don't notify</option>
        ${pagers.map((name) => html`<option value="${name}" ${name === chosen ? raw('selected') : ''}>${name}</option>`)}
      </select></label>
      <div class="actions"><button class="button" data-action="passkey-notify-test" ${chosen ? '' : raw('disabled')}>Send test</button></div>`
      : html`<p class="note">Add a Pocket Pager profile first: <span class="mono">agentio pagerio profile add</span></p>`}`;
}

async function loadPasskeys() {
  state.passkeys = null; // loading: asked once until a result lands
  const res = await api('/ui/api/passkeys');
  // A lost session leaves it unloaded, so the section loads again once signed back in.
  state.passkeys = res.ok ? res.body : res.lost ? undefined : 'error';
  if (!res.lost && currentRoute().view === 'settings') render();
}

VIEWS.settings = () => html`
  ${pageHead({ title: 'Settings' })}
  <div class="readable">
    <h2>About</h2>
    <ul class="list">
      ${listItem({ title: 'Address', message: html`<span class="mono">${location.origin}</span>` })}
      ${listItem({ title: 'Version', message: html`<span class="mono">${state.version ? 'v' + state.version : 'unknown'}</span>` })}
    </ul>
    <h2>Browser session</h2>
    <p>Ends after 30 idle minutes. Signing out leaves the vault unlocked.</p>
    <div class="actions"><button class="button" data-action="sign-out">Sign out</button></div>
    ${passkeysSection()}
    <h2>Danger zone</h2>
    <p><b>Lock the vault.</b> Every agent fails until someone unlocks it here with the passphrase or a passkey.</p>
    <div class="actions"><button class="button danger" data-action="lock">Lock the vault…</button></div>
  </div>`;

ACTIONS['sign-out'] = async () => {
  if (!(await confirmLeaveKey())) return;
  await api('/ui/api/logout', { method: 'POST' });
  leaveHub(false);
};

ACTIONS.lock = async () => {
  if (!(await confirmLeaveKey())) return;
  const ok = await confirmDialog({
    title: 'Lock the vault?',
    body: `Every agent using this hub stops getting credentials until someone unlocks it here. That’s ${plural(state.keys.length, 'machine')}. Scheduled jobs on them fail meanwhile.`,
    action: 'Lock the vault',
  });
  if (!ok) return;
  const res = await api('/ui/api/lock', { method: 'POST' });
  if (res.lost) return;
  if (!res.ok) { toast(res.error, 'error'); return; }
  toast('Vault locked');
  leaveHub(true);
};

/** Shows an enrolment problem under the form, without redrawing it and losing what was typed. */
function showPasskeyError(message) {
  const err = $('passkey-error');
  err.textContent = `✗ ${message}`;
  err.hidden = false;
}

/** A cancelled sheet is not a failure; say what to try, with no ✗. */
function showPasskeyCancelled() {
  const err = $('passkey-error');
  err.textContent = 'Nothing was added. If a password manager extension opened instead of your device’s prompt, choose its “Use a different passkey” option, or turn off its passkey saving for this site.';
  err.hidden = false;
}

/**
 * True when the hub refused a step. A lost session already shows the gate; any other refusal
 * (a wrong passphrase, a passkey that did not verify) is the hub's own message, shown under the form.
 */
function apiFailed(res) {
  if (res.ok) return false;
  if (!res.lost) showPasskeyError(res.error);
  return true;
}

/** True when a system sheet gave no credential, after showing why: the cancel guidance, or the error with ✗. */
function ceremonyFailed(result) {
  if (result.credential) return false;
  if (result.cancelled) showPasskeyCancelled();
  else if (result.error) showPasskeyError(result.error);
  return true;
}

/**
 * Enrolment: the passphrase is checked, then the create sheet. When the authenticator returns the PRF key
 * at creation the hub saves the passkey right away; otherwise a get sheet obtains it and the hub saves it then.
 */
SUBMITS['add-passkey'] = async (form) => {
  const button = $('passkey-add');
  const label = button.textContent;
  $('passkey-error').hidden = true;
  const name = form.elements.name.value.trim();
  const passphrase = form.elements.passphrase.value;
  if (!name) { showPasskeyError('Name the passkey.'); return; }
  if (!passphrase) { showPasskeyError('Enter the passphrase.'); return; }
  button.disabled = true;
  button.textContent = 'Adding…';
  try {
    const options = await api('/ui/api/passkeys/register/options', { method: 'POST', body: JSON.stringify({ name, passphrase }) });
    if (apiFailed(options)) return;
    const created = await passkeyCeremony('create', options.body);
    if (ceremonyFailed(created)) return;
    const verified = await api('/ui/api/passkeys/register/verify', { method: 'POST', body: JSON.stringify({ response: created.credential }) });
    if (apiFailed(verified)) return;
    if (!verified.body.passkey) {
      const asserted = await passkeyCeremony('get', verified.body.options);
      if (ceremonyFailed(asserted)) return;
      const finished = await api('/ui/api/passkeys/register/finish', { method: 'POST', body: JSON.stringify({ response: asserted.credential }) });
      if (apiFailed(finished)) return;
    }
    state.passkeys = undefined;
    toast(`Passkey “${name}” added`);
    if (currentRoute().view === 'settings') render();
  } finally {
    const again = $('passkey-add');
    if (again) { again.disabled = false; again.textContent = label; }
  }
};

ACTIONS['remove-passkey'] = async (el) => {
  const ok = await confirmDialog({
    title: `Remove “${el.dataset.name}”?`,
    body: 'It can no longer unlock the vault or sign in. The passphrase still works.',
    action: 'Remove',
  });
  if (!ok) return;
  const res = await api(`/ui/api/passkeys/${encodeURIComponent(el.dataset.id)}`, { method: 'DELETE' });
  if (res.lost) return;
  if (!res.ok) { toast(res.error, 'error'); return; }
  toast('Passkey removed');
  state.passkeys = undefined;
  render();
};

CHANGES['passkey-notify'] = async (select) => {
  const res = await api('/ui/api/passkeys/notify', { method: 'PUT', body: JSON.stringify({ profile: select.value || null }) });
  if (res.lost) return;
  if (!res.ok) toast(res.error, 'error');
  else toast(select.value ? `The hub will page you with ${select.value}` : 'The hub will not page you');
  state.passkeys = undefined;
  render();
};

ACTIONS['passkey-notify-test'] = async () => {
  const res = await api('/ui/api/passkeys/notify/test', { method: 'POST' });
  if (res.lost) return;
  if (res.ok) toast('Test page sent');
  else toast(res.error, 'error');
};
