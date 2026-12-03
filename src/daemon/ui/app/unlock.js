// The gate: unlock the vault, or sign this browser in. Shown at boot when there is no
// session or the vault is locked, and by api() whenever the daemon answers 401 or 503.
// Before the admin has loaded it fills the page. After that it opens as a dialog over
// the screen, so a session that ends mid-task loses nothing the owner typed. The hash is
// kept, so an approval link opened while locked lands on the approval after unlocking.

/** True when the owner asked their system for less motion: every animation below is skipped. */
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, reducedMotion() ? 0 : ms));

/** The vault icon, inline so its dial can turn (see `.vault` in admin.css). */
const vaultArt = () => raw(VAULT_ICON.replace('<svg ', '<svg class="vault" id="vault" aria-hidden="true" '));

/** The top of every gate-style screen: the vault icon over the name. */
const gateHead = () => html`<div class="stacked">${vaultArt()}<span>agentio</span></div>`;

/** Plays one state change on the vault: checking (dial turns), nope (one shake), open (quarter turn). */
function vaultMood(mood) {
  const art = $('vault');
  if (!art) return;
  art.classList.remove('checking', 'nope', 'open');
  void art.getBoundingClientRect(); // so the same mood can play twice in a row
  if (mood) art.classList.add(mood);
}

/**
 * `locked` tells apart a locked vault (no agent can get credentials) from a browser
 * that simply has no session (after Sign out, 30 idle minutes, or a new browser)
 * while the vault stays unlocked for every agent already using it.
 */
function gateMarkup(locked) {
  return html`<div class="gate">${gateHead()}
    <h1 id="gate-title">${locked ? 'Unlock the vault' : 'Sign in to continue'}</h1>
    <p class="lede">${locked ? "Your agents can't get their keys until you unlock it." : 'The vault is unlocked and your agents keep working.'}</p>
    <button class="button wide mb-24" id="passkey-btn" data-action="passkey-unlock" hidden>${locked ? 'Unlock with passkey' : 'Sign in with passkey'}</button>
    <form data-submit="unlock" novalidate>
      <label class="form-field"><span class="label">Passphrase</span>
        <input class="input" type="password" id="passphrase" autocomplete="current-password" aria-describedby="unlock-error"></label>
      <span id="unlock-error" class="field-error" role="alert" hidden></span>
      <button class="button strong wide" id="unlock-btn">${locked ? 'Unlock' : 'Sign in'}</button>
      <p class="help center">Forgot the passphrase? It can't be recovered.</p>
    </form></div>`;
}

function showUnlock(locked) {
  // An authorize request mid-`loadRequest` can lose its session before the request
  // loads; clear a still-loading one here so it is fetched again once signed back in.
  if (state.ui.auth && state.ui.auth.step === 'loading') state.ui.auth = null;
  if (state.loaded) {
    // Mid-task: keep the screen and everything typed on it, and ask over it.
    const dialog = $('gate-dialog');
    if (dialog.open && dialog.dataset.locked === String(locked)) return; // already asking; keep what is typed
    const typed = dialog.open && $('passphrase') ? $('passphrase').value : '';
    dialog.dataset.locked = String(locked);
    dialog.innerHTML = gateMarkup(locked).__html;
    $('passphrase').value = typed; // the mode flipped while open: keep what was typed
    if (!dialog.open) dialog.showModal();
    $('passphrase').focus();
    offerPasskey();
    return;
  }
  showChrome(false);
  main.innerHTML = gateMarkup(locked).__html;
  setTitle();
  $('passphrase').focus();
  offerPasskey();
}

/**
 * Shows the passkey button once the hub says a passkey exists and this page can use one here (not on an
 * IP address). Inside the AgentIO app the web view cannot: only an app that runs the passkey sheet itself can.
 */
async function offerPasskey() {
  if (isIpHost(location.hostname)) return;
  if (window.agentioCompanion ? typeof window.agentioCompanion.passkeySignIn !== 'function' : !window.PublicKeyCredential) return;
  const probe = await api('/ui/api/session');
  const button = $('passkey-btn');
  if (probe.ok && probe.body.passkeys === true && button) button.hidden = false;
}

/** Sign out or lock on purpose: forget the screen and show the full-page gate. */
function leaveHub(locked) {
  state.loaded = false;
  state.passkeys = undefined;
  // The owner chose to leave: a key shown once is forgotten, not kept in memory.
  state.ui.shownKey = null;
  const dialog = $('gate-dialog');
  if (dialog.open) dialog.close();
  dialog.textContent = '';
  showUnlock(locked);
}

/** A message in the gate's error line, with a ✗ unless `plain`; the passphrase field, when there is one, takes the focus. */
function showGateError(message, plain = false) {
  const err = $('unlock-error');
  const input = $('passphrase');
  err.textContent = plain ? message : `✗ ${message}`;
  err.hidden = false;
  if (!input) return;
  input.setAttribute('aria-invalid', 'true');
  input.focus();
  input.select();
}

SUBMITS.unlock = async () => {
  const button = $('unlock-btn');
  const input = $('passphrase');
  const label = button.textContent;
  $('unlock-error').hidden = true;
  input.removeAttribute('aria-invalid');
  if (!input.value) { showGateError('Enter the passphrase.'); return; }
  button.disabled = true;
  button.textContent = 'Checking…';
  vaultMood('checking');
  let opened = false;
  try {
    const res = await api('/ui/api/unlock', { method: 'POST', body: JSON.stringify({ passphrase: input.value }) });
    if (!res.ok) {
      vaultMood('nope');
      showGateError(res.status === 401 ? 'Wrong passphrase. Try again.' : res.error);
      return;
    }
    opened = await enterHub(button);
  } finally {
    if (!opened && $('unlock-btn')) {
      $('unlock-btn').disabled = false;
      $('unlock-btn').textContent = label;
    }
  }
};

/** After the hub accepted the passphrase or the passkey: check the session cookie stuck, play the opening, load the admin. */
async function enterHub(button) {
  const probe = await api('/ui/api/session');
  if (!probe.ok || !probe.body.authenticated) {
    vaultMood('nope');
    showGateError('Unlocked, but the browser didn’t keep the session cookie. Open the admin at http://127.0.0.1:7890/ui or over HTTPS.');
    return false;
  }
  button.textContent = 'Opening…';
  vaultMood('open');
  await pause(250);
  await openHub();
  return true;
}

/** A refused passkey step: the vault shakes and the gate's error line says why. */
function passkeyRefused(message) {
  vaultMood('nope');
  showGateError(message);
}

/** The hub's error for a refused call, with its suggestion. */
const hubRefusal = (res) => (res.suggestion ? `${res.error} ${res.suggestion}` : res.error);

/**
 * Runs one passkey step from the passkey button: busy while it runs, and as it was again unless
 * `step` resolved true (it moved on: the hub opened, or the sheet went back to the app).
 */
async function passkeyStep(button, step) {
  const label = button.textContent;
  $('unlock-error').hidden = true;
  $('passphrase')?.removeAttribute('aria-invalid');
  button.disabled = true;
  button.textContent = 'Checking…';
  vaultMood('checking');
  let moved = false;
  try {
    moved = await step();
  } finally {
    const again = $('passkey-btn');
    if (!moved && again) {
      again.disabled = false;
      again.textContent = label;
    }
  }
}

/**
 * The hub's options, the system sheet, then the hub's verdict on the assertion (posted with `extra`):
 * the hub's reply, or null once the gate shows why not (nothing for a closed sheet). `fallback` follows a
 * failed sheet: what to do instead on this screen.
 */
async function passkeyAssertion(extra = {}, fallback = 'Use the passphrase instead.') {
  const options = await api('/ui/api/passkeys/unlock/options', { method: 'POST', body: '{}' });
  if (!options.ok) { passkeyRefused(options.error); return null; }
  const sheet = await passkeyCeremony('get', options.body);
  if (sheet.cancelled) { vaultMood(null); return null; } // back to the form, silently
  if (sheet.error) { passkeyRefused(`${sheet.error} ${fallback}`); return null; }
  const res = await api('/ui/api/passkeys/unlock', { method: 'POST', body: JSON.stringify({ response: sheet.credential, ...extra }) });
  if (!res.ok) { passkeyRefused(hubRefusal(res)); return null; }
  return res;
}

/**
 * Inside the AgentIO app: the app runs the passkey sheet (this web view cannot) and brings back a one-time
 * code with its verifier, which the hub trades for this web view's session. True once signed in.
 */
async function appPasskeySignIn() {
  let reply = null;
  try {
    reply = await window.agentioCompanion.passkeySignIn();
  } catch { /* an older app, or a broken bridge: an error below */ }
  const result = parseBridgeReply(reply);
  if ('cancelled' in result) { vaultMood(null); return false; }
  if ('error' in result) { passkeyRefused(result.error); return false; }
  const res = await api('/ui/api/passkeys/handoff', { method: 'POST', body: JSON.stringify({ code: result.code, verifier: result.verifier }) });
  if (!res.ok) { passkeyRefused(hubRefusal(res)); return false; }
  return true;
}

/** Unlock or sign in with a passkey: in a browser the system sheet is here; inside the app, the app's. */
ACTIONS['passkey-unlock'] = (button) => passkeyStep(button, async () => {
  const signedIn = window.agentioCompanion ? await appPasskeySignIn() : (await passkeyAssertion()) !== null;
  return signedIn && enterHub(button);
});

// ---------- The AgentIO app's passkey sheet ----------

const HANDOFF_INVALID = 'This sign-in link is not valid. Close this window and try again.';

/**
 * The page the app opens in its passkey sheet (`#passkey-handoff?…`), whatever this browser's session:
 * one button, since WebAuthn needs a click, and a way back to the app. Anyone can be sent such a link, so
 * the page says who should continue. A link that does not validate (null) gets the screen with no
 * button and no way back: there is no state to send back.
 */
function showHandoff(handoff) {
  showChrome(false);
  main.innerHTML = html`<div class="gate">${gateHead()}
    <h1>Sign in to the AgentIO app</h1>
    ${handoff ? html`<p class="lede">Your passkey unlocks the vault if it is locked, and signs the app in. Continue only if the AgentIO app opened this window.</p>
    <button class="button strong wide" id="passkey-btn" data-action="passkey-handoff">Continue with passkey</button>
    <span id="unlock-error" class="field-error" role="alert" hidden></span>
    <p class="help center"><a href="${handoffCallback({ error: 'cancelled' }, handoff.state)}" data-action="handoff-cancel">Cancel</a></p>`
    : html`<p class="lede" role="alert">${HANDOFF_INVALID}</p>`}
  </div>`.__html;
  setTitle();
}

/** Continue: the passkey signs in for the app's challenge, and the one-time code goes back to the app. */
ACTIONS['passkey-handoff'] = (button) => passkeyStep(button, async () => {
  // Read again: only a hash that still validates is echoed into the callback.
  const handoff = parseHandoffHash(location.hash);
  if (!handoff) { passkeyRefused(HANDOFF_INVALID); return false; }
  const res = await passkeyAssertion({ handoff: { challenge: handoff.challenge } }, 'Close this window and use the passphrase in the AgentIO app.');
  if (!res) return false;
  const callback = handoffCallback({ code: res.body && res.body.code }, handoff.state);
  if (!callback) { passkeyRefused('The hub did not give a sign-in code. Close this window and try again.'); return false; }
  button.textContent = 'Opening the app…';
  vaultMood('open');
  location.href = callback;
  return true;
});

ACTIONS['handoff-cancel'] = () => {
  const handoff = parseHandoffHash(location.hash);
  const callback = handoff && handoffCallback({ error: 'cancelled' }, handoff.state);
  if (!callback) { showGateError(HANDOFF_INVALID); return; }
  showGateError('Cancelled — close this window.', true);
  location.href = callback;
};

async function openHub() {
  const dialog = $('gate-dialog');
  if (dialog.open) {
    dialog.close();
    dialog.textContent = '';
    // The screen and what was typed on it stay; only the data underneath refreshes.
    // An authorize screen that lost its request to the 401 must render to load it again.
    const stalled = currentRoute().view === 'authorize' && (!state.ui.auth || state.ui.auth.step === 'loading');
    if ((await loadAll()) && (!formOpen() || stalled)) render();
    return;
  }
  if (await loadAll()) render();
}
