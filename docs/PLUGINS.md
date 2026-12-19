# Plugins: authentication and requirements

For each plugin: how it signs in, whose app or key it uses, what the vault stores, and what's needed before wide or commercial use.

**Last reviewed:** 2026-12-19. Update this file whenever a plugin's authentication changes, or a plugin is added or removed.

## Summary

| Plugin | Sign-in method | Whose app or key | Approval needed from the provider | Open problems |
|---|---|---|---|---|
| gmail, gdrive, gdocs, gsheets, gslides, gcal, gtasks, gchat, gscript | OAuth 2.0, browser, `localhost` callback | **agentio's shared Google app** | **Yes, above 100 users:** Google verification, plus a yearly CASA security assessment for restricted scopes | Secret in the public code. 100-user lifetime cap. |
| github | OAuth 2.0, browser, `localhost` callback | **agentio's shared GitHub app** | No | Secret in the public code ([#95](https://github.com/plosson/agentio/issues/95)) |
| jira, confluence | OAuth 2.0 (Atlassian "3LO"), browser, `localhost` callback | **agentio's shared Atlassian app** (one app for both) | No review. Sharing must be on. | Secret in the public code, needed for every refresh ([#96](https://github.com/plosson/agentio/issues/96)). Personal data reporting duty. |
| dropbox | OAuth 2.0 with PKCE; the user pastes the code shown by Dropbox | **The user's own Dropbox app** | No | None |
| spotify | OAuth 2.0 with PKCE, browser, `127.0.0.1` callback | **The user's own Spotify app** | No | 5-user Development Mode limit. Sign-in expires after 6 months. |
| revolut | OAuth 2.0 with a signed JWT (private key); the user pastes the redirect URL | **The user's own Business API certificate** | No | None |
| slack | Incoming webhook URL (send only), or a user token (`xoxp-`) for the user and channel commands | **The user's own Slack app** | No | None |
| whatsapp | A linked device (QR code or 8-character code), through the unofficial Baileys library; the daemon holds the connection | **The user's own WhatsApp account**, no app | No | **Meta may ban the number.** Use a dedicated one. |
| discourse | Admin API key | **Created by the user on their forum** | No | None |
| kite | Device sign-in: the browser approves a code on the Kite server, which hands out a CLI token | **The user's own Kite server and account**, no app | No | Token dies after 90 days unused |
| memory | Bearer token of the proxy in front of the user's own Graphiti REST server; the URL is a profile value | **The user's own server and token**, no app | No | The server needs its own LLM key (OpenAI) to extract facts |
| metube | HTTP basic auth (user and password) in front of the user's own MeTube server; the URL is a profile value. A server without auth takes no credentials | **The user's own server**, no app | No | YouTube often asks datacenter IPs to sign in; downloads then fail until the server runs from another IP or has cookies |
| higgsfield | API key (`<key id>:<key secret>`), sent as `Authorization: Key …` to api.higgsfield.ai | **Created by the user at console.higgsfield.ai** | No | Generations are paid from the account balance; the API key cannot read the balance |
| picsi | A separate Chrome/Chromium/Edge window through Picsi's Discord login, or an existing Picsi session token | **The user's own Picsi account**, no Discord token or developer app | No published API approval process; third-party access is not confirmed | Internal web endpoints may change; needs a Chromium browser for sign-in. Picsi's terms restrict automation without authorization |
| notes | API key of the user's own apple-notes-api server, sent as a Bearer token | **The user's own server, on their Mac**, no app | No | The server must be reachable from the agent; exposing it is up to the user |
| pagerio | The user's secret pager URL; posting to it sends the page | **The user's own Pocket Pager account**, no app | No | Anyone with the URL can page its owner |
| claude | OAuth 2.0 with PKCE, browser, code pasted back from `platform.claude.com/oauth/code/callback`, with **Claude Code's client**; or a `claude setup-token` token or an Anthropic API key. Prompts run through the user's own `claude` CLI; artifacts call the hosted Artifacts MCP | **Claude Code's client** for the sign-in; the user's own account, token or key | No public third-party client or artifact API contract | Uses Claude Code's OAuth client outside Claude Code, and a private artifacts endpoint. Prompts need the `claude` CLI; artifacts need an account OAuth token, not an API key |
| chatgpt | OAuth 2.0 with PKCE, browser, `localhost:1455/auth/callback`, with **OpenAI's Codex client**; or an OpenAI API key. Prompts run through the user's own `codex` CLI | **OpenAI's public Codex client** for the sign-in; the user's own account or key | No | Uses Codex's OAuth client outside codex. Needs the `codex` CLI where the command runs |
| elastic | API keys for Elasticsearch, Kibana and Elastic Cloud, each with its URL, sent as `Authorization: ApiKey …` | **Created by the user in Kibana or Elastic Cloud** | No | None |
| recommand | API key id and secret, sent as HTTP basic auth to app.recommand.eu | **Created by the user in Recommand, API Keys** (per team; playground teams have their own keys) | No | Sends and deletes on a live team cannot be undone: they need `--yes` there |
| jev | TypeSafe API key, sent as a Bearer token | **Created by the user at console.typesafe.ai** | No | None |
| falco | The user's own Horus email and password, plus optional 2FA; the vault keeps only the refresh token | **The user's own account**, no app | No | Check that Horus's terms allow a third-party tool |
| sql | Database connection URL (PostgreSQL, MySQL, SQLite) | **The user's own database** | No | None |
| secrets | None: the user types or imports the values | **The user's own values** | No | Anyone with a hub key that covers the profile receives every value in it |
| rss | None (public feed URL) | — | No | None |
| MCP servers (`agentio mcp add <cmd> <url>`) | OAuth 2.1 with PKCE S256 (discovered from the server's 401), a static bearer token, custom headers, or none | **The server's own authorization server**: a pre-registered client (`--client-id`), else Dynamic Client Registration; Client ID Metadata Documents are wired but off until `AGENTIO_MCP_CLIENT_METADATA_URL` is set | No | A hub key that may manage profiles can add, refresh and remove MCP servers on the hub |

A plugin that uses **agentio's shared app** depends on agentio's standing with the provider: its secret, its quota, its user limits and its approval. A plugin that uses **the user's own app or key** has none of these dependencies.

The redirect URIs below are what the code sends. Each provider must have them registered on agentio's app.

The **"Create your own app"** steps below were checked against each provider's official documentation on 2026-09-27, with the source linked. Details the documentation doesn't state are marked **not confirmed**. Providers change their consoles, so check the labels again if a step doesn't match.

---

## Google (gmail, gdrive, gdocs, gsheets, gslides, gcal, gtasks, gchat, gscript)

**Code:** `src/plugins/google/oauth.ts`, `src/config/credentials.ts` (`GOOGLE_OAUTH_CONFIG`)

**Sign-in**
- OAuth 2.0 in the system browser, with a `localhost` callback on a free port.
- The code is exchanged for tokens with the client secret.
- The daemon refreshes access tokens.

**agentio's Google app**
- **Project number:** `931954287794`
- **Settings:** user type External, "In production", **not verified**
- **For users, this means:**
  - tokens don't expire after 7 days;
  - users see an "unverified app" warning;
  - the app is capped at **100 users over its lifetime**. The cap covers everyone who uses agentio's client, self-hosted users included, and it can't be reset.

**What the vault stores:** access token, refresh token, expiry, account email.

**Scopes per plugin.** Class: **R** restricted, **S** sensitive, **NS** non-sensitive.

| Plugin | Scopes |
|---|---|
| gmail | gmail.readonly **R**, gmail.compose **R**, gmail.modify **R**, gmail.settings.basic **R**, gmail.send **S**, userinfo.email NS |
| gdrive (read-only) | drive.readonly **R**, userinfo.email NS. Enough for `gdrive list`/`search`/`get` with `md5Checksum`, exact size and `modifiedTime` (`--json`, `--fields`), and for `gdrive list --recursive`, which pages 1000 items at a time and lists shared-drive folders too (`supportsAllDrives`) |
| gdrive (full) | drive **R**, userinfo.email NS. `gdrive move` with several files (`--to`, `--batch`) and `gdrive shortcut` send their calls through the Drive batch endpoint (`/batch/drive/v3`) with this same scope; each call in a batch still counts against the Drive quota. `gdrive shortcut` needs only read access to the target (it may belong to another account) and write access to the parent |
| gdocs | documents **S**, drive **R**, userinfo.email NS. Full drive because `gdocs update` rewrites docs agentio did not create; profiles signed in with the older drive.file scopes must sign in again (`agentio profile reauth gdocs`) |
| gsheets | spreadsheets **S**, drive.file NS, drive.readonly **R**, userinfo.email NS |
| gslides | presentations **S**, drive.file NS, drive.readonly **R**, userinfo.email NS |
| gcal | calendar **S**, userinfo.email NS |
| gtasks | tasks **S**, userinfo.email NS |
| gchat | chat.messages.create **S**, chat.messages.readonly **R**, chat.spaces.readonly **S**, chat.memberships.readonly **S**, directory.readonly, drive.readonly **R**, userinfo.email NS. drive.readonly lets `gchat attachments` / `gchat download` fetch Drive files shared in messages; uploaded files only need chat.messages.readonly. Profiles signed in before drive.readonly was added keep working, but their Drive attachments fail until they sign in again (`agentio profile reauth gchat`) |
| gscript | script.projects **S**, drive **R**, userinfo.email NS |

The Gmail, Drive and Chat classes are confirmed from Google's documentation. For calendar, tasks, documents, spreadsheets, presentations, script.projects and directory.readonly, confirm the class in the Google Cloud console.

**What's needed for more than 100 users.** Two options:
1. **Get agentio's app verified by Google:**
   - reduce the scopes;
   - a website, a privacy policy with Google's Limited Use wording, terms of use, a demo video, and a test account for reviewers;
   - a yearly CASA security assessment for restricted scopes, about $675 to $9,000 a year;
   - agents stop receiving raw tokens from agentio's own app, and the vault calls Google for them instead;
   - Google's July 2026 rules for agents: user confirmation of agent actions, prompt-injection protection, and token encryption with managed keys.
2. **Or each user brings their own Google app.**
   - The vault stores the user's client ID and secret.
   - A setup wizard helps create the app; it can be automated with gclientid, or guided.
   - No Google review is needed.

**Known problems**
- The client secret is in the public code, obfuscated. Google's API terms (4b) forbid embedding credentials in open-source projects. Anyone who copies it uses up the 100-user cap.
- No option lets users bring their own Google app yet.
- **gchat webhook profiles.** "Sign in again" asks for a new webhook URL, checks it, and replaces the old one. A failing webhook usually means it was deleted, and a new URL is the only fix.
- **gchat** only works with a Business or Enterprise Google Workspace account. Google lists this as a prerequisite of the Chat API.

### Create your own Google app

agentio can't use your own Google app yet: it always uses its shared app. These steps are for when that option is added.

1. In the Google Cloud console, create or select a project.
2. **Enable the APIs** you need: **Menu > APIs & Services > Library > Google Workspace**, click the API, then **Enable**. One API per plugin:

   | Plugin | API to enable |
   |---|---|
   | gmail | Gmail API |
   | gdrive | Drive API |
   | gdocs | Docs API |
   | gsheets | Sheets API |
   | gslides | Slides API |
   | gcal | Calendar API |
   | gtasks | Tasks API |
   | gchat | Chat API, People API for `directory.readonly`, and Drive API for Drive attachments |
   | gscript | Apps Script API |

3. **Set up the consent screen:** **Menu > Google Auth platform > Branding**. If it says "Google Auth platform not configured yet", click **Get Started**.
   1. **App Information:** fill in **App name** and **User support email**, then click **Next**.
   2. **Audience:** choose **Internal** if your account is part of a Google Workspace or Cloud Identity organisation, which means no warning screen and no user limit. Otherwise choose **External**, which is the only option for personal Gmail accounts. Click **Next**.
   3. **Contact Information:** enter an email address, then click **Next**.
   4. **Finish:** tick **I agree to the Google API Services: User Data Policy**, then click **Continue**, then **Create**.
4. **External apps only: publish the app.** Go to **Audience** and click **Publish app**. Without this, the app stays in Testing, and **every sign-in expires after 7 days**.
   - Google then shows an "unverified app" warning when you sign in. It lets personal-use apps (fewer than 100 users) click through it.
5. **Create the client:** **Menu > Google Auth platform > Clients > Create Client**. Set **Application type** to **Desktop app**, enter a **Name**, click **Create**, then download the JSON file.
   - A Desktop client has no redirect URI field. Google expects a loopback listener on a random port.
   - agentio's code uses `http://localhost:<port>/callback`. Google recommends `127.0.0.1` over `localhost`, and doesn't confirm that a path like `/callback` works on a loopback redirect **(not confirmed)**.
6. **gscript only:** switch on **Google Apps Script API** at https://script.google.com/home/usersettings. Without it, the API can't reach your script projects.
7. **gchat only, to send messages:** go to **Chat API > Configuration**.
   - Under **Application info**, fill in **App name** (up to 25 characters), **Avatar URL** (an HTTPS link to a square PNG or JPEG) and **Description** (up to 40 characters).
   - Switch off **Enable interactive features**, then click **Save**.
   - Reading needs only the enabled API.

Sources: [enable APIs](https://developers.google.com/workspace/guides/enable-apis), [consent screen](https://developers.google.com/workspace/guides/configure-oauth-consent), [credentials](https://developers.google.com/workspace/guides/create-credentials), [loopback redirect](https://developers.google.com/identity/protocols/oauth2/native-app), [publishing status](https://support.google.com/cloud/answer/15549945), [unverified apps](https://support.google.com/cloud/answer/13464323), [Chat configuration](https://developers.google.com/workspace/chat/configure-chat-api), [Apps Script API](https://developers.google.com/apps-script/api/how-tos/enable), [clasp README](https://github.com/google/clasp).

---

## GitHub

**Code:** `src/plugins/github/oauth.ts`, `src/config/credentials.ts` (`GITHUB_OAUTH_CONFIG`)

**Sign-in**
- OAuth 2.0 in the browser, with a `localhost` callback.
- The code is exchanged with the client secret.
- The `state` value comes from `Math.random()`.

**What the vault stores:** access token (non-expiring), username, email.

**Scope:** `repo`, full access to public and private repositories.

**What's needed:** nothing from GitHub. OAuth apps have no review and no user limit.

**Known problems**
- The client secret is in the public code, and GitHub treats it as confidential. The fix is to switch to GitHub's device flow, which needs no secret: [#95](https://github.com/plosson/agentio/issues/95).
- `repo` is broad. A GitHub App with per-repository permissions would be narrower. That's for later.
- **Expiring tokens.** GitHub's docs say **Expire user access tokens** is on by default for OAuth apps, with 8-hour access tokens and 6-month refresh tokens. agentio stores no GitHub refresh token and doesn't refresh, so an app with this setting would stop working after 8 hours. #95 must handle this.
- agentio's callback uses `localhost`. GitHub recommends `127.0.0.1`.

### Create your own GitHub OAuth app

agentio can't use your own GitHub app yet. These steps are for when that option is added, and for setting up the device flow.

1. On github.com, click your profile picture, then **Settings > Developer settings > OAuth apps > New OAuth App**. If you have none yet, the button says **Register a new application**.
2. Fill in:
   - **Application name** and **Homepage URL**;
   - **Application description** (optional);
   - **Authorization callback URL**, which is required. For a local callback, use a loopback address such as `http://127.0.0.1/callback`. GitHub then accepts any port: "The `redirect_uri` does not need to match the port specified in the callback URL for the app."
3. Tick **Enable Device Flow** if agentio uses the device flow (#95). The device flow needs no client secret.
4. **Expire user access tokens** is on by default. Leave it off until agentio can refresh GitHub tokens (see Known problems). This is our advice, not GitHub's.
5. Click **Register application**.
6. For the browser flow only, generate a client secret on the app's page. The exact button label is **not confirmed**.

Notes:
- **Callback matching.** GitHub has a new wildcard setting for callbacks. It's on for apps that had a single callback before 2026-08-03. When it's off, the redirect must match the callback URL exactly.
- **Device flow.** GitHub suggests the device flow only for constrained environments such as command-line tools. Otherwise it prefers PKCE.

Sources: [creating an OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app), [authorizing OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps), [best practices](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/best-practices-for-creating-an-oauth-app).

---

## JIRA and Confluence (Atlassian)

**Code:** `src/plugins/jira/oauth.ts`, `src/plugins/confluence/oauth.ts`, `src/config/credentials.ts` (`JIRA_OAUTH_CONFIG`, shared by both)

**Sign-in**
- OAuth 2.0 (3LO) in the browser, with a `localhost` callback on a fixed port.
- The client secret is used for the code exchange **and for every token refresh**.

**What the vault stores:** access token, refresh token, expiry, cloud ID, site URL.

**Scopes**
- **JIRA:** `read:jira-work`, `write:jira-work`, `read:me`, `offline_access`
- **Confluence:** `read:page:confluence`, `write:page:confluence`, `read:space:confluence`, `read:comment:confluence`, `write:comment:confluence`, `search:confluence`, `read:me`, `offline_access`
- `search:confluence` is a **classic** scope; the other Confluence scopes are **granular**. `read:me` comes from the **User Identity API**. `offline_access` is requested in the authorization URL, not set in the console.

**What's needed**
- No review. Users see "not reviewed by Atlassian"; a Marketplace listing is optional.
- **Sharing** must be on in agentio's app's distribution settings. A 3LO app is private by default: only its creator can use it.
- **The personal data reporting API:** apps that store personal data must report stored accounts every 7 days and delete the data of closed accounts. ([guide](https://developer.atlassian.com/cloud/jira/platform/user-privacy-developer-guide/))

**Known problems**
- `agentio jira users search` and `users get` call `/rest/api/3/user/search` and `/rest/api/3/user`, which Atlassian documents under the classic `read:jira-user` scope. agentio does not request it yet: adding it to `JIRA_SCOPES` before it is enabled on agentio's shared Atlassian app in the developer console would break every Jira sign-in. Until both are done, those commands may fail with a message saying so; assignee and reporter account ids are in `jira search --json`.
- The client secret is in the public code. Atlassian's guidance says never to distribute it.
- Atlassian has no device flow and no sign-in method without a secret: PKCE for public apps is still a feature request, [ECO-283](https://jira.atlassian.com/browse/ECO-283).
- **Fix options:**
  - hosted vaults hold the secret on the server and do the exchange and refreshes there;
  - self-hosted users bring their own Atlassian app, which is free and needs no review. No option for that exists yet. Tracked in [#96](https://github.com/plosson/agentio/issues/96).
- **Atlassian's policy may forbid that second option.** Its docs say: "Apps that collect API tokens or instruct customers to create individual 3LO apps don't comply with our Security requirements for cloud apps and Acceptable use policy." It's unclear whether a self-hosted tool whose users each create a private app for themselves counts. Resolve this before building it.

### Create your own Atlassian app

agentio can't use your own Atlassian app yet. See the policy warning above.

1. On developer.atlassian.com, click your profile icon, then **Developer console > Create > OAuth 2.0 integration**.
2. Enter a name and choose the grant type: **Account-level grant**, or **Resource-level grant** (limited to the sites you select).
3. **Permissions:** click **Add** next to **Jira API**, **Confluence API** and **User Identity API** (for `read:me`).
4. For each API, click **Configure** and add the scopes listed above. The console's tab names are **not confirmed**.
5. **Authorization:** click **Configure** next to **OAuth 2.0 (3LO)**, set the **Callback URL** to `http://localhost:9999/callback` (the fixed port in agentio's code), then click **Save changes**. Whether Atlassian accepts a `localhost` callback is **not confirmed**.
6. **Settings:** copy the **Client ID** and **Secret**.
7. **Sharing:** leave it off if only you use the app. "When you create an OAuth 2.0 (3LO) app, it's private by default. This means that only you can install and use it."

Sources: [3LO apps](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/), [enabling 3LO](https://developer.atlassian.com/cloud/oauth/getting-started/enabling-oauth-3lo/), [Jira scopes](https://developer.atlassian.com/cloud/jira/platform/scopes-for-oauth-2-3LO-and-forge-apps/), [Confluence scopes](https://developer.atlassian.com/cloud/confluence/scopes-for-oauth-2-3LO-and-forge-apps/), [managing apps](https://developer.atlassian.com/cloud/oauth/getting-started/managing-oauth-apps/).

---

## Dropbox

**Code:** `src/plugins/dropbox/`

**Sign-in**
- OAuth 2.0 with PKCE, with `token_access_type=offline` to get a refresh token.
- Dropbox shows the code in the browser, and the user pastes it.
- No secret and no redirect URI are used.

**What the vault stores:** app key, access token, refresh token, expiry, account ID, email, name.

**Scopes:** `account_info.read`, `files.metadata.read`, `files.content.read`, `files.content.write`, `sharing.read`, `sharing.write`

### Create your own Dropbox app (required)

1. Go to the [App Console](https://www.dropbox.com/developers/apps) and click **Create app**.
2. Choose scoped access, then the access type **Full Dropbox**, not **App folder**.
   - The access type **can't be changed later**. To change it, you must delete the app and create a new one.
   - The exact wizard label "Scoped access" is **not confirmed**.
3. Enter a name and click **Create app**.
4. On the **Permissions** tab, enable `account_info.read`, `files.metadata.read`, `files.content.read`, `files.content.write`, `sharing.read` and `sharing.write`, then save. Saving through a **Submit** button is shown in Dropbox's screenshots but **not confirmed** in its text.
5. On the **Settings** tab, copy the **App key**. agentio doesn't need the app secret.

Notes:
- **No redirect URI needed:** "if unspecified, the authorization code is displayed on dropbox.com for the user to copy and paste to your app."
- **The app stays in development status.** It works for your own account. Other users can be added with **Enable additional users**.
- **Scope changes:** if you change the scopes later, sign in again with `agentio dropbox profile add`.

Sources: [OAuth guide](https://docs.dropboxapi.com/dropbox-api/docs/oauth), [developer guide](https://www.dropbox.com/developers/reference/developer-guide), [App Console tutorial](https://docs.dropboxapi.com/dropbox-api/docs/get-started/tutorial/app-console).

**What's needed:** nothing from agentio. A single shared agentio app would need Dropbox production approval once it passes 50 users (the development limit is 500).

---

## Spotify

**Code:** `src/plugins/spotify/`

**Sign-in**
- OAuth 2.0 with PKCE, browser, callback on `http://127.0.0.1:3010/callback` (fixed port). Spotify rejects `localhost`.
- With `--no-browser`, the user pastes the redirect URL or the code.
- No secret is used.

**What the vault stores:** client ID, access token, refresh token, expiry, sign-in date (`authorizedAt`), granted scopes, user ID, display name, read-only flag.

**Scopes**
- Read: `user-read-private`, `user-library-read`, `user-follow-read`, `playlist-read-private`, `playlist-read-collaborative`, `user-top-read`, `user-read-recently-played`, `user-read-playback-state`, `user-read-currently-playing`, `user-read-playback-position`
- Write: `user-library-modify`, `user-follow-modify`, `playlist-modify-public`, `playlist-modify-private`, `ugc-image-upload`, `user-modify-playback-state`
- `--read-only` requests the read scopes only. Write and playback commands then fail with `READ_ONLY_PROFILE` before any request is sent.

### Create your own Spotify app (required)

Every agentio user runs a Development Mode app.

1. Go to the [Developer Dashboard](https://developer.spotify.com/dashboard) and click **Create app**. You need Spotify Premium, and the app owner must keep it.
2. Under **Redirect URIs**, add `http://127.0.0.1:3010/callback` exactly as written.
3. Under **Which API/SDKs are you planning to use**, select **Web API**.
4. Copy the **Client ID**. agentio doesn't need the client secret.
5. To let another person use the app, add their Spotify email under **User Management**. The limit is 5 people.

Then run `agentio spotify profile add --client-id <id>`. Without `--client-id`, the command prints these steps and asks for the ID.

Notes:
- **Sign-in lasts 6 months.** Since June 2026, Spotify refresh tokens expire 6 months after the first sign-in, and refreshing doesn't extend that. `agentio status` and `agentio doctor` warn when fewer than 14 days remain. Sign in again with `agentio profile reauth spotify`.
- **Library search is local.** The API can't search your own library or playlists, so `spotify library search` and `spotify playlist find` fetch every page on each run and filter locally. This uses many requests from the Development Mode quota.
- **Playback** needs Spotify Premium and an active device (desktop, phone, web player, or a daemon such as spotifyd). The API doesn't play audio itself.
- **Developer Terms** (v10 and later) forbid using Spotify content to train ML or AI models. Sending metadata to an LLM for a user-facing task is allowed; don't use exports or command output as training data.

**What's needed:** nothing from agentio. Each user's app stays in Development Mode, limited to 5 users.

---

## Revolut Business

**Code:** `src/plugins/revolut/`

**Sign-in**
- OAuth 2.0, authenticated with a JWT signed by the user's private key (client assertion).
- The user approves in the browser, then pastes the redirect URL or the code.
- Works with production or sandbox.

**What the vault stores:** environment, client ID, private key (PEM), redirect URI, access token, refresh token, expiry.

### Create your Revolut Business API access (required)

**Before you start**
- An active Revolut Business account on the **Grow** plan or above. This comes from Revolut's Help Centre and may vary by region.
- Your user must have the **Manage Integrations**, **Manage API** and **View Business** permissions.

**Steps**
1. **Create a private key and certificate:**
   ```
   openssl genrsa -out privatecert.pem 2048
   openssl req -new -x509 -key privatecert.pem -out publiccert.cer -days 1825
   ```
   Fill in at least one field when `openssl` asks, for example Country Name.
2. In the Revolut Business web app, click the gear icon (top right), then **APIs > Business API**.
3. Under **API Certificates**, click **Add API certificate**.
   1. Paste the whole content of `publiccert.cer`, including the BEGIN and END lines, into **X509 public key**.
   2. Set the **OAuth redirect URI**. For testing, Revolut says "you can use any URL", for example `https://example.com`. Whether `http://localhost` works is **not confirmed**.
   3. Give it a title and click **Continue**.
4. Copy the **ClientID**.
5. Run `agentio revolut profile add`. Give it the client ID, the path to `privatecert.pem` and the redirect URI.
6. agentio opens Revolut's consent page. Click **Authorise** and complete the 2-step check.
7. Revolut redirects to your redirect URI with a `code`. Paste the whole URL into agentio **within 2 minutes**, the code's lifetime.

Notes:
- **agentio signs its requests with your private key.** The key's issuer is taken from the redirect URI's domain, so that domain must match what you registered.
- **Sandbox:** a separate account at `sandbox-business.revolut.com`. Choose `sandbox` in agentio.
- **Token lifetimes:** access tokens last 40 minutes, and the refresh token doesn't expire.

Sources: [make your first API request](https://developer.revolut.com/docs/guides/manage-accounts/get-started/make-your-first-api-request), [sandbox](https://developer.revolut.com/docs/guides/manage-accounts/get-started/prepare-sandbox-environment), [Help Centre](https://help.revolut.com/en-IS/business/help/integrating-with-external-apps/revolut-business-api/question-using-revolut-business-api/).

**What's needed:** nothing from agentio. A single shared agentio app would need Revolut's Open Banking API, which is only for regulated providers (an AISP licence), so it isn't an option.

---

## Slack

**Code:** `src/plugins/slack/`

**Sign-in:** one of two profile types, chosen by `agentio slack profile add` (or `--token` for the second):
- **Incoming webhook URL.** It can only **send** messages to one channel.
- **User token** (`xoxp-`). The `users` and `channels` commands, and `send --channel`, act as the person who installed the app. Setup checks the token with `auth.test` and refuses bot tokens (`xoxb-`).

**What the vault stores:** webhook URL and channel name; or the user token, with the workspace id and name and the user name it acts as.

**Profile name:** `--profile` is optional. The name defaults to the channel name, else `webhook`, for a webhook, and to the workspace name for a token. It is made unique like every other service.

### Create your Slack webhook (required)

1. Open https://api.slack.com/apps?new_app=1, click **Create an app**, then **Blank app**, then **Continue**.
2. Enter the **App Name**, select the **Workspace**, then click **Create**.
3. In the left sidebar, click **Incoming Webhooks** and switch **Activate Incoming Webhooks** on.
4. Click **Add New Webhook to Workspace**, choose a channel, and confirm. For a private channel, you must be a member first.
5. Copy the URL from **Webhook URLs for Your Workspace**. It starts with `https://hooks.slack.com/services/`.

Notes:
- **Admin approval.** If your workspace requires admin approval for apps, step 4 becomes a request that an Owner or app manager must approve.
- **What a webhook can't do:** it posts only to its own channel, and can't change the sender's name or icon, or delete messages.
- **agentio's own setup text is outdated.** It says "create a new app"; Slack's current flow is "Create an app" then "Blank app".

### Create your Slack user token (for the users, channels, messages and canvases commands)

1. Open https://api.slack.com/apps?new_app=1, click **Create an app**, then **Blank app**, choose the workspace, then **Create**.
2. In **OAuth & Permissions**, under **User Token Scopes** (not Bot Token Scopes), add: `users:read`, `users:read.email`, `channels:read`, `groups:read`, `im:read`, `mpim:read`, `channels:manage`, `groups:write`, `channels:write.invites`, `groups:write.invites`, `channels:write`, `chat:write`, `im:write`, `channels:history`, `groups:history`, `im:history`, `mpim:history`, `search:read`, `canvases:read`, `canvases:write`, `files:read`.
3. Click **Install to Workspace**, signed in as a workspace admin, and copy the **User OAuth Token**.
4. Run `agentio slack profile add --token` and paste it.

Notes:
- **Adding a scope later** needs **Reinstall to Workspace**; the token normally stays the same. A missing scope fails with an error that names it.
- **Private channels** are visible to the token only while its user is a member.
- **Sending.** `slack send --channel` posts as you with `chat.postMessage` (`chat:write`). A member given as `@handle`, email or user id gets a DM, opened with `conversations.open` (`im:write`). Posting to a channel you are not in fails with `not_in_channel`. A profile made before these scopes existed needs them added, **Reinstall to Workspace**, then `agentio slack profile add --token` again.
- **Business+ limits:** the API can change a channel's name, topic and purpose, and archive it. Deleting a channel and other channel settings need Enterprise Grid (`admin.*`), so they stay in the Slack app.
- **Token rotation** must stay off: the profile has no refresh token.
- **Reading messages.** `slack messages` needs the four `*:history` scopes. Without `search:read` it still works, but it leaves out replies in threads that started before `--since`, and says so.
- **Canvases.** `slack canvases get` downloads a canvas from `files.slack.com` and converts it to Markdown; `set` writes Markdown back as the whole content. Embedded files, layouts and underlining have no Markdown form: `get` lists them on stderr, and a `set` replaces them with what the Markdown says.
- **Public channels you are not in.** `slack messages --include-public` lists them with `conversations.list` (`channels:read`) and reads them with `conversations.history` (`channels:history`), without joining. A channel Slack refuses (`not_in_channel`, `missing_scope`) is left out with a warning naming it. Nothing is joined, marked read or posted.
- **Files.** `slack download` and `slack attachments` need `files:read`: without it, Slack answers a download with its sign-in page, which agentio refuses rather than saves. A profile made before this scope existed needs it added, **Reinstall to Workspace**, then `agentio slack profile add --token` again.
- **Names cache.** Authors' names, real names and display names come from `users.list`, cached for a day per workspace and user under `~/.config/agentio/cache/slack/` (names only, no emails). Permalinks are built from the workspace URL `auth.test` returns, with no call per message.

Sources: [incoming webhooks](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks), [app quickstart](https://docs.slack.dev/app-management/quickstart-app-settings), [app approval](https://slack.com/help/articles/222386767).

**What's needed:** nothing. `slack messages` reads through your own app, which Slack treats as an internal app with normal rate limits (about 50 calls a minute on `conversations.history` and `conversations.replies`). The limit of 1 call a minute and 15 messages applies only to apps distributed to other workspaces outside the Slack Marketplace; agentio would hit it only if it ever offered a shared Slack app.

---

## WhatsApp

**Code:** `src/plugins/whatsapp/`

**Sign-in**
- A linked device, as WhatsApp Web is, through [Baileys](https://github.com/WhiskeySockets/Baileys), an unofficial library.
- `agentio whatsapp profile add` shows a QR code to scan on the phone. With `--phone`, it shows an 8-character code to type on the phone instead, which is easier over SSH.
- The agentio daemon holds the connection, locally or on the hub. The CLI never opens one, so the daemon must be running.

**What the vault stores:** the profile, and the key of its store. Nothing else, and the vault is not written when messages arrive.

**What the store holds:** the auth state (Signal keys), the chat index, the last 100 messages of each chat (their text, and for media the address and key needed to download the file, never the file), and the names known. It is encrypted, lives next to the vault at `stores/whatsapp/<profile>/`, and only the daemon opens it. It is not part of `vault export`. If it is lost, the profile must be paired again.

Notes:
- **Ban risk.** Baileys is not WhatsApp's own API, and Meta can ban a number used for automation. **Use a dedicated number**, not your personal one.
- **One connection per link.** If two daemons use the same link, WhatsApp drops one of them. That session shows `replaced` and stops reconnecting.
- **Read receipts.** `read` marks the messages it returns as read (blue ticks), unless you pass `--no-read-receipts`. A read-only profile never sends receipts and cannot send messages.
- **Hidden IDs.** WhatsApp increasingly identifies people by a hidden ID (`…@lid`) instead of their number, especially group members and people who are not in your contacts. Such a person is shown by name and ID, without a number. Sending to them still works.
- **Names.** Names come from the contacts saved on the phone, the names people set for themselves, and group names. `send` and `read` accept a name only when it matches exactly one of these. `contacts` lists them.
- **Media.** `read` shows media as a placeholder such as `[image]`, with the message ID and the file's type, name and size. `download <chat> <messageId>` and `read --download-media <dir>` fetch the file from WhatsApp's servers through the daemon, which decrypts it. Downloading sends nothing to the chat: no read receipt and no presence. Media stored by agentio 3.40 or earlier has only its placeholder; for it, the daemon first asks the account's own phone for the message: for the chat's history before the next message, or, for the newest message of a chat, to send it again. The request goes to the linked phone, never to the chat, so the phone must be online. WhatsApp keeps files on its servers for a limited time only. agentio sends text only.
- **Not confirmed:** whether a reconnecting device receives the chat list again or only the messages sent while it was offline, and whether contact names come back on each connection. agentio keeps everything it receives and asks for the contact sync on each connection, so either way works.

**What's needed:** nothing from Meta, and no app. The WhatsApp Business Cloud API would avoid the ban risk; it is future work.

---

## Discourse

**Code:** `src/plugins/discourse/`

**Sign-in:** an admin API key, sent in the `Api-Key` header with a username.

**What the vault stores:** forum URL, API key, username.

### Create your Discourse API key (required)

You need to be an admin of the forum.

1. Go to **Admin > Advanced > API Keys** (`<forum>/admin/api/keys`) and click **Add API key**.
2. Fill in **Description**.
3. Choose **User Level**:
   - **Single User**: the key acts as one user, and a username field appears.
   - **All Users**: the key acts as whichever user is named in each request.
4. Choose **Scope**:
   - **Global**: anything that user may do.
   - **Read-only**: reading only.
   - **Granular**: you pick the allowed actions.
   Which granular scopes agentio's commands need is **not confirmed**. **Global** works.
5. Click **Save** and copy the key. **It's shown only once.**
6. Run `agentio discourse profile add` with the forum URL, the key and the username.

Notes:
- **A key can't do more than its user can.**
- **Discourse revokes keys that go unused for 180 days,** by default (the site setting `revoke_api_keys_unused_days`).
- **agentio's own setup text is outdated.** It says "New API Key"; the button is now **Add API key**.

Source: [create and configure an API key](https://meta.discourse.org/t/create-and-configure-an-api-key/230124).

**What's needed:** nothing.

---

## Kite

**Code:** `src/plugins/kite/device-auth.ts`, `src/plugins/kite/commands.ts`

Kite is a fork of Open Artifact. The plugin talks to its REST API, never to its MCP endpoint.

**Sign-in**
- `agentio kite profile add --url <server>` asks the server for a code (`POST /api/auth/device`), prints the code and the approval link, then opens the browser. `--no-browser` only prints them, for SSH.
- The approval page signs the person in first if needed (Google sign-in on kite.chuut.com), then asks them to approve the code.
- agentio polls `POST /api/auth/device/token` until the code is approved, refused or expired. The token is handed out once.
- The approval link must be on the same site as the server URL, or agentio refuses to open it.
- `agentio profile reauth kite` repeats the sign-in against the stored URL and keeps the profile name.

**What the vault stores:** server URL, CLI token, account email, the expiry given at sign-in.

**Expiry:** the server gives tokens 90 days and pushes the expiry forward on every request, so there is no refresh. A token unused for 90 days, or revoked on the web ("Where you are signed in"), stops working; the fix is `agentio profile reauth kite`. On a hub, reauth runs on the hub machine.

**Remote mode:** agents with a key that covers the profile receive the whole credential, token included, as with the other static-token plugins.

**What's needed:** an account on the Kite server. There is no app to create and no key to copy.

---

## Graphiti memory

**Code:** `src/plugins/memory/`

Stores facts linked to a document id, and searches them, in the user's own [Graphiti](https://github.com/getzep/graphiti) REST server (`server/graph_service`, the FastAPI server, not the MCP server). Graphiti extracts entities and facts from each text with its own LLM; agentio only sends text and reads facts back.

**Sign-in:** a bearer token, sent as `Authorization: Bearer <token>`. Graphiti's server has no auth of its own, so the token is checked by a proxy in front of it (Caddy, for example).
- The server URL is never built in. Each profile names one server: `agentio memory profile add <name> --url <server>`. Several profiles are several servers; commands pick one with `--profile`.
- The token is never a command-line flag. `profile add` takes it from `--token-stdin`, else from `AGENTIO_MEMORY_TOKEN`, else asks for it with hidden input.
- Setup calls `GET /healthcheck` with the token, which checks both the proxy and that the URL is a Graphiti server. With `--group`, it also lists that group's latest episode.
- No expiry and no refresh. A new token on the proxy breaks the profiles that use it; run `profile add` again.

**What the vault stores:** server URL, token, optional default group.

**Remote mode:** agents with a key that covers the profile receive the whole credential, token included, as with the other static-token plugins.

### How documents are traced

`add` sends one message to `POST /messages`. The episode's `source_description` is `ref:<id>` followed by ` url:<url>` when there is a link, with the id percent-encoded, and its name defaults to `ref:<id>`. agentio picks the episode uuid, so it can report it. `search` and `entity` read each fact's `episodes` and resolve them to refs by listing the group's recent episodes (`--scan`, default 1000). The server has no route to read one episode or filter by source.

### Limits of the REST server

- `POST /messages` answers 202 and extracts facts in a background queue: facts reach search later, and a failure there (no LLM key, for example) is only in the server's logs.
- No entity lookup by name. `entity` searches for the name, takes the graph node most matching facts share, and reads the facts around it with `POST /get-memory`.
- `DELETE /episode/{uuid}` removes the episode node only. `forget` therefore also deletes the facts (`DELETE /entity-edge/{uuid}`) whose every source episode is being forgotten, and keeps those another document supports. Entity nodes stay: there is no route to delete them.
- Episodes are listed per group (`GET /episodes/{group_id}?last_n=N`), newest first, so `add`, `episodes`, `entity` and `forget` need a group: `--group` or the profile's default. `search` without any group covers every group but cannot resolve refs.
- `POST /clear` and `DELETE /group/{group_id}` are not exposed: they wipe the whole graph or a whole group.

### Set up the server (required)

1. Run Graphiti's REST server with a graph database (FalkorDB or Neo4j) and an `OPENAI_API_KEY` for extraction and embeddings.
2. Put a proxy in front of it that refuses any request without `Authorization: Bearer <token>`. Don't expose the server without it.
3. Run `agentio memory profile add <name> --url <server URL> [--group <id>]` and paste the token.

---

## Apple Notes

**Code:** `src/plugins/notes/`

agentio does not talk to Notes.app itself. It talks to [apple-notes-api](https://github.com/plosson/apple-notes-api), a REST server the user runs on the Mac that has Notes. The server drives Notes.app through AppleScript.

**Sign-in:** the server's API key (`NOTES_API_KEY`), sent as `Authorization: Bearer <key>`.
- `agentio notes profile add --url <server>` asks for the key when `--api-key` is absent, so the key can stay out of shell history.
- Setup calls `GET /health` without the key first, to check that the URL is an apple-notes-api server on macOS. Then it calls `GET /v1/folders` with the key.
- A refused key stops setup. If Notes.app does not answer (Automation permission not granted yet, or Notes.app busy), the key still works, so the profile is saved with a warning.
- There is no expiry and no refresh. Changing `NOTES_API_KEY` on the Mac breaks every profile at once; run `agentio notes profile add` again.

**What the vault stores:** server URL, API key.

**Remote mode:** agents with a key that covers the profile receive the whole credential, API key included, as with the other static-token plugins.

### Set up the server (required)

1. On the Mac that has Notes, clone apple-notes-api and run `./scripts/install.sh`. It writes a random key to `.env`, prints it, and starts the server at login.
2. The first request asks macOS for permission to control Notes. Allow it in **System Settings > Privacy & Security > Automation**.
3. The server listens on `127.0.0.1:8787`. To reach it from another machine, use Tailscale Serve or an SSH tunnel. Don't expose it to the internet.
4. Run `agentio notes profile add --url <server URL>` and paste the key.

**What's needed:** a Mac with Notes signed in, and a network path from the agent to the server. Optional: Full Disk Access for the server's `node` binary, so `notes get` shows which checklist items are ticked; the server reads them from Notes' database, read-only.

---

## MeTube

**Code:** `src/plugins/metube/`

Downloads video or audio from YouTube, X, Instagram and the other sites yt-dlp supports, through the user's own [MeTube](https://github.com/alexta69/metube) server. agentio only talks to MeTube's HTTP API (`/add`, `/history`, `/delete`, `/download/`, `/audio_download/`); yt-dlp and ffmpeg run on the server, so the CLI has no dependencies. `get` queues links, polls `/history` until they finish, saves the files (to `~/Downloads` by default) and removes them from the server unless `--keep` is given.

**Sign-in:** the server URL, plus a user and password when the server sits behind HTTP basic auth. MeTube has no login of its own, so a server on the internet needs a proxy in front of it (see `docs/metube-server.md`).
- `agentio metube profile add --url <url> --username <user>` asks for the password when `--password` is absent, so it stays out of shell history. An empty username stores no credentials.
- Setup calls `/version`, then `/history` to prove the credentials. A refused login (401/403) stops setup.
- There is no expiry and no refresh.

**What the vault stores:** the URL, the user and the password. Output never shows the password.

**Remote mode:** agents with a key that covers the profile receive the whole credential, password included, as with the other static-credential plugins.

**What's needed:** a MeTube server, ideally with `DELETE_FILE_ON_TRASHCAN=true` so removing a finished download also deletes its file.

---

## Higgsfield

**Code:** `src/plugins/higgsfield/`

Runs any model of the [Higgsfield API](https://docs.higgsfield.ai) (Soul, Genjutsu, Kling, Hailuo and the others listed at console.higgsfield.ai). It is generic: `run <model-id>` posts a JSON body to `https://api.higgsfield.ai/<model-id>` with a fresh `Idempotency-Key`, polls `GET /requests/{id}/status` (2 s, growing to 10 s) until `completed`, `failed`, `nsfw` or `canceled`, and saves every output URL (`images`, `video`, `audio`, `audios` and any other `{ url }` field). The body comes from `--json-body` and repeated `--arg key=value` (a repeated key or `key[]=` makes an array; numbers, booleans, null and JSON are typed). A string value with a media extension (.jpg, .jpeg, .png, .webp, .gif, .wav, .mp4) that is not a URL is a local file: it is uploaded through `POST /files/generate-upload-url` and a `PUT` to the presigned URL, and replaced by its `public_url`. A full queue (`429 account_queue_full`), a 5xx or a network failure on submission is retried after `Retry-After` with the same `Idempotency-Key`, so no duplicate is created. Also `estimate` (`POST /estimate/<model-id>`, shows `usd` or the model's pricing text), `upload`, `status`, `fetch`, `cancel` (queued only), `delete` (`DELETE /requests/{id}`) and `list`, which reads a local record of submitted requests under `~/.config/agentio/cache/higgsfield/` because the API cannot list requests.

**Sign-in:** an API key from console.higgsfield.ai, as `<key id>:<key secret>`.
- `agentio higgsfield profile add` asks for the key when `--key` is absent, so it stays out of shell history.
- Setup checks the key by asking for the status of a request id that does not exist: 404 means the key works, 401/403 that it does not. It costs nothing.
- There is no expiry and no refresh.

**What the vault stores:** the key. Output shows only the first characters of the key id; the key never goes to the upload or output URLs.

**Remote mode:** agents with a key that covers the profile receive the whole credential, as with the other static-credential plugins.

**What's needed:** a Higgsfield API account with balance. Only completed requests are charged; `failed` and `nsfw` are refunded.

---

## Picsi.Ai

**Code:** `src/plugins/picsi/`

Makes one image face swap per invocation through the same internal web protocol as the official Chrome extension (inspected version 1.0.3). It does not send messages or commands to Discord. See `agentio picsi --help` for the current commands and options.

**Sign-in**

- `agentio picsi profile add` opens `https://www.picsi.ai/user/login` in a dedicated Chrome, Chromium or Edge window. The user signs in to Discord there. Agentio reads only Picsi's `/user/callback` response through the browser's local debugging connection, before its script can close the window or log the session. The response is parsed as JSON, never evaluated as JavaScript. The returned session is checked with `GET /user/info` before the host saves it.
- Picsi extracts `window.opener.postMessage` and calls it as a detached function. In Chrome, when its opener is a different origin, this sends to the callback window itself. A localhost opener therefore never receives the session. Capturing the callback response avoids that broken handoff and also works when Picsi serves its script as plain text.
- The browser uses a new temporary profile and a debugging port bound locally. Agentio never attaches to a running personal browser or reads an existing browser profile. It closes its own browser and deletes the temporary profile on success, refusal or timeout (three minutes). This follows [Chrome's requirement to separate debugging from real profiles](https://developer.chrome.com/blog/remote-debugging-port). `AGENTIO_CHROME` can name a compatible browser executable if automatic detection does not find one.
- `--no-browser` asks for an existing Picsi session token as a hidden answer, for machines without a browser.
- `agentio picsi profile add --token` asks for an existing **Picsi session token** as a hidden answer. An explicit `--token <value>` is also accepted. This is never a Discord account token.
- Reauthentication opens a new browser sign-in. No refresh endpoint or session lifetime is documented; an expired session requires signing in again or replacing the profile with a current token.
- Browser regressions run a real Chromium browser against local sign-in responses, covering callback parsing, immediate closure, plain-text responses, cancellation and refused sign-in. Account lookup and swaps use local fakes; a successful live sign-in and swap still need validation with the user's account.

**What the vault stores:** the Picsi session token, display name and email. Public account output excludes the token. Local photos are read when a swap is requested; the plugin does not keep a face library.

**Image processing:** the CLI obtains a processing ticket from `POST /api/morph/token`, waiting ten seconds between queue responses, and posts one multipart request to `/api/morph/image`. It sends the source and target images, extension-compatible options, target coordinates and the ticket's timing fields. Image submission is never retried automatically, to avoid a duplicate charge. Input files are JPG, PNG or WebP, at most 30 MB each. Paid accounts select the face nearest to `--at` (default: image centre); free accounts select the largest face. The output file must be new. Downloads carry no Picsi session header. GIF and video processing are outside this integration.

**Remote mode:** agents with a key that covers the profile receive the Picsi session, as with the other static-credential plugins. Read-only profiles cannot submit swaps.

**Provider support:** these are internal endpoints, not a documented public API, and the implementation may need updating when Picsi changes its web service. Manual use does not establish provider approval. [Picsi's terms](https://www.picsi.ai/en/terms) prohibit automation without explicit authorization. The [official extension guide](https://www.picsi.ai/en/docs/chrome-extension) describes the underlying manual workflow.

---

## Pocket Pager

**Code:** `src/plugins/pagerio/`

Sends a page (a push notification on the owner's iPhone and Mac) by posting to a [Pocket Pager](https://pagerio.chuut.com) URL. Only `send` is implemented.

**Sign-in:** the pager URL, `https://pagerio.chuut.com/p/<16 letters and digits>`, copied from the dashboard. The URL is the only secret: there is no account key.
- `agentio pagerio profile add` asks for the URL when `--url` is absent, so it can stay out of shell history.
- Setup refuses anything not shaped like a pager URL, then checks it with one POST whose body is not valid JSON. The server looks the URL up before it reads the body, so a known URL answers 400 and an unknown one 404. Nobody is paged. An unknown URL stops setup.
- There is no expiry and no refresh.

**What the vault stores:** the pager URL. Errors and output show only its host, never the URL.

**Remote mode:** agents with a key that covers the profile receive the whole credential, URL included, as with the other static-token plugins.

**What's needed:** a Pocket Pager account (Google sign-in on the dashboard), and the iPhone or Mac app signed in to receive pages.

---

## Claude

**Code:** `src/plugins/claude/`

Asks Claude a prompt by running the user's own `claude` CLI (Claude Code). agentio never installs it. Artifact commands separately call Anthropic's hosted Artifacts MCP directly, without a model call or a Claude CLI process; see [the API and export notes](claude-artifacts.md).

`agentio claude profile add` asks how to add Claude: a Claude account sign-in (the default, which agentio renews), a `claude setup-token` token, or a token or key pasted in. `--method account|setupToken|paste` chooses without asking; `--token` implies `paste`.

**Sign-in (Claude account):** OAuth 2.0 with PKCE in the browser, the same flow as `claude` uses when it cannot listen on localhost. It uses Claude Code's client, not an app of the user's or of agentio's.
- Authorize endpoint: `https://claude.com/cai/oauth/authorize` (it redirects to claude.ai), with `code=true`. Token endpoint: `https://platform.claude.com/v1/oauth/token`, JSON bodies.
- Client id: `9d1c250a-e61b-44d9-88ed-5944d1962f5e`.
- Redirect URI: `https://platform.claude.com/oauth/code/callback`. That page shows `code#state`, which the user pastes back; the state must match. No local port is used, so it works on a hub or a machine without a browser.
- Scopes: the six `claude` asks for: `user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload user:plugins`. Which of them artifacts need is not known.
- Constants read from Claude Code 2.1.348. If Anthropic changes them, sign-in stops working until they are updated.
- agentio has its own refresh-token chain, separate from the local `claude` login. Signing in with agentio does not log `claude` out, and the reverse.
- The refresh token rotates on refresh. The daemon refreshes it, and `secretFields: ['refreshToken']` keeps it out of what remote agents receive.
- `agentio profile reauth claude <name>` signs in again.

**Sign-in (token or key):**
- The token kind follows its prefix: `sk-ant-oat…` is a subscription token from `claude setup-token`, `sk-ant-api…` is an Anthropic API key from console.anthropic.com.
- `--method setupToken` runs `claude setup-token` (offered only when `claude` is installed) and then asks for the token it shows. The token is not checked until the first prompt.
- A `setup-token` token lasts a year, has no refresh, and has only the `user:inference` scope. When it expires, run `claude setup-token` and add the profile again.
- Such a token still reads artifacts: on 2026-12-19, a token refused by the profile endpoint for lacking scope listed them. Artifact writes with it are untested. API keys do not work for artifacts.

**Where the token goes:** for prompts, to the `claude` CLI as `CLAUDE_CODE_OAUTH_TOKEN` (account sign-in or setup token) or `ANTHROPIC_API_KEY`. For artifact commands, the account access token is sent as a Bearer token to `https://api.anthropic.com/api/artifacts/mcp`. The refresh token goes only to `platform.claude.com`.

**How the CLI runs:**
- In an empty temporary directory, removed afterwards.
- With `--tools ""`, `--strict-mcp-config` and `--setting-sources ""`, so it has no tools, no MCP servers and no settings from the machine.
- The inherited `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_AUTH_TOKEN` are removed first, so a key in the caller's shell cannot win. So are `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY` and `ANTHROPIC_BASE_URL`, so the token goes only to Anthropic.

**What the vault stores:** the token, its kind, and an optional default model. For an account sign-in, also the refresh token, the expiry and the email.

**Remote mode:** agents with a key that covers the profile receive the credential, token included, except an account sign-in's refresh token: the hub refreshes and agents get the current access token. Prompts require the `claude` CLI on the agent's machine; artifact commands do not. `agentio doctor` warns when it is not installed. Artifact creation, updates, edits and deletion obey read-only profile/key restrictions.

**What's needed:** for prompts, the `claude` CLI and any of the three sign-ins. For artifacts, an account sign-in or a subscription token (the sign-in renews itself); no vendor CLI is needed at runtime.

---

## ChatGPT

**Code:** `src/plugins/chatgpt/`

Asks ChatGPT a prompt by running the user's own `codex` CLI. agentio never installs it. There are two sign-ins: a ChatGPT account, or an OpenAI API key.

**Sign-in (ChatGPT account):** OAuth 2.0 with PKCE in the browser, the same flow as `codex login`. It uses OpenAI's public Codex client, not an app of the user's or of agentio's.
- Authorize and token endpoints: `https://auth.openai.com/oauth/authorize` and `/oauth/token`.
- Client id: `app_EMoamEEZ73f0CkXaXp7hrann`.
- Redirect URI: `http://localhost:1455/auth/callback`. OpenAI registered port 1455 and this path for the client, so the port must be free.
- Scopes: `openid profile email offline_access` to sign in, `openid profile email` to refresh.
- Constants read from codex-cli 0.155.1. If OpenAI changes them, sign-in stops working until they are updated.
- agentio has its own refresh-token chain, separate from any local `codex login`. Signing in with agentio does not log codex out, and the reverse.
- The refresh token rotates on every refresh. The daemon refreshes it, and `secretFields: ['refreshToken']` keeps it out of what remote agents receive.
- `agentio profile reauth chatgpt <name>` signs in again.

**Sign-in (API key):** an OpenAI API key from platform.openai.com. It does not expire and is passed to codex as `CODEX_API_KEY`.

**How the CLI runs:**
- For a ChatGPT sign-in, codex gets a temporary `CODEX_HOME` with an `auth.json` that holds the access token and an empty refresh token. The real refresh token is never written there and never passed to codex.
- The inherited `OPENAI_API_KEY`, `CODEX_API_KEY` and `CODEX_HOME` are removed first. So are the base URLs and endpoint overrides codex reads (`OPENAI_BASE_URL`, `CODEX_AUTHAPI_BASE_URL`, `CODEX_APP_SERVER_CHATGPT_BASE_URL`, `CODEX_CLOUD_TASKS_BASE_URL`, `CODEX_OSS_BASE_URL`, `CODEX_AGENT_IDENTITY_AUTHAPI_BASE_URL`, `CODEX_AGENT_IDENTITY_JWKS_BASE_URL`, `CODEX_REFRESH_TOKEN_URL_OVERRIDE`, `CODEX_REVOKE_TOKEN_URL_OVERRIDE`), so the credential goes only to OpenAI.

**What the vault stores:** for a ChatGPT sign-in, the access, refresh and ID tokens, the account id, the email, the expiry and an optional default model. For an API key, the key.

**Remote mode:** agents receive the credential without the refresh token, so they cannot rotate the chain. The `codex` CLI must be installed on the agent's machine. `agentio doctor` warns when it is not.

**What's needed:** the `codex` CLI (`npm i -g @openai/codex`), and a ChatGPT account or an OpenAI API key.

---

## Elastic

**Code:** `src/plugins/elastic/`

Calls the Elasticsearch, Kibana and Elastic Cloud REST APIs over HTTP. Nothing else needs to be installed.

**Sign-in:** API keys, given to `agentio elastic profile add`. A profile holds one or more of these connections:
- Elasticsearch: a URL and an API key (`--es-url`, `--es-api-key`).
- Kibana: a URL and an API key (`--kibana-url`, `--kibana-api-key`).
- Elastic Cloud: an API key (`--cloud-api-key`), for the public API at `https://api.elastic-cloud.com` unless `--cloud-url` names another.
- In a terminal, the first question is what to connect: Elasticsearch (search and documents, on Elastic Cloud or a server of the user's), the Elastic Cloud API (deployments and projects), Kibana, or several of these. Only the questions for that choice follow. With several, an empty URL or key skips that connection.
- Once any flag is given, nothing else is asked, except the API key of a URL given without one, so the key can stay out of shell history.
- Before saving, each connection is checked with one read: `GET /_security/_authenticate` for Elasticsearch, which any valid key may call whatever its privileges, `GET /api/status` for Kibana, `GET /api/v1/deployments` for Cloud. Nothing is saved unless all of them answer and accept their key.
- Username and password sign-in is not offered.

**How requests are sent:**
- Each key goes only to its own connection's URL, as `Authorization: ApiKey <key>`. Kibana requests also carry `kbn-xsrf: true`.
- Redirects are not followed, so a key is never sent to another server.
- A raw request's path must start with a single `/`, and an index or document id of `.` or `..` is refused: either could send a request somewhere other than intended.
- A read-only profile runs reads only: `search`, `esql`, `info`, `health`, `indices`, `mapping`, `get`, and raw `GET` or `HEAD` requests. Any other method, `index` and `delete` are refused.

**What the vault stores:** for each connection, its URL and API key.

**Remote mode:** agents with a key that covers the profile receive the whole credential, keys included.

**What's needed:** an API key for each connection. Give the key the least access the agent needs.

---

## Recommand

Recommand.eu is a Peppol access point. agentio talks to its REST API (`https://app.recommand.eu/api/v1`, OpenAPI at `/openapi`) with an API key: the key id and secret go in an HTTP basic `Authorization` header. Keys are made per team in Recommand under API Keys, and carry permissions such as `exchange.documents.send`; a missing one is a 403 that agentio reports as PERMISSION_DENIED.

`agentio recommand profile add` checks the key (`/api/core/auth/verify`) and records the team kind from `/api/v1/playgrounds/current`: `live` (404), `playground` (simulated deliveries) or `test-network` (real Peppol Test Network). On a live team, sending and deleting need `--yes`; playgrounds never ask. `--read-only` profiles refuse every write. Webhook secrets are masked in output.

Every `send` command can also email the document: `--email-to` (repeatable), `--email-when always|on_peppol_failure`, `--email-subject`, `--email-html-body <html>` or `--email-html-body-file <path>` (`-` for stdin), and `--email-reply-to <address>`. The HTML body flags are exclusive, as gmail's `--body` and `--body-file` are, and a file loses one trailing newline. All of them need `--email-to`.

No approval is needed from Recommand. In every team, a company must pass identity verification (a person opens the `verificationUrl` and accepts) before it sends or receives, so tests on a fresh playground company need that click first.


**Code:** `src/plugins/jev/`

Asks [Jev](https://docs.typesafe.ai/api) (TypeSafe AI's System One API, `https://api.typesafe.ai/v1/systemone`) a typed question about some input: yes/no, choice or score.

**Sign-in:** an API key created at console.typesafe.ai, sent as `Authorization: Bearer <key>`.
- `agentio jev profile add` asks for the key when `--api-key` is absent, so the key can stay out of shell history.
- Setup asks one short yes/no question to check the key and the model. A refused key stops setup.
- There is no expiry and no refresh.

**What the vault stores:** API key, and an optional default model.

**Remote mode:** agents with a key that covers the profile receive the whole credential, API key included, as with the other static-token plugins.

**What's needed:** a TypeSafe account and an API key.

---

## Falco (Horus Software)

**Code:** `src/plugins/falco/`

**Sign-in**
- Email and password on Horus's sign-in service (`accounts.horus-software.be`), plus an optional second factor.
- The password isn't stored.
- The profile is tied to one organisation.

**What the vault stores:** refresh token and its expiry, access token, organisation, user ID and email.

**Sign in again from a remote machine:** the old refresh token isn't revoked. It stays valid until it expires.

**Scopes:** `myhorus`, `billing`, `falco`, `oclaf` at sign-in. Refreshes return only 3 of the 4.

**What's needed:** no app registration. **To check:** that Horus's terms allow a third-party tool to sign in on the user's behalf.

---

## SQL

**Code:** `src/plugins/sql/`

**Sign-in:** a database connection URL. PostgreSQL, MySQL and SQLite are supported.

**What the vault stores:** connection URL (with the password, if the URL has one) and a display name.

**What's needed:** nothing. For safety, use a database user with the least access needed, ideally read-only.

---

## Secrets

**Code:** `src/plugins/secrets/`

Stores named secrets, such as passwords and API keys, in the vault, grouped by profile. Nothing is called outside agentio.

**Sign-in:** none. `agentio secrets profile add --profile <name>` creates an empty profile; `set` and `import` fill it.
- `set` without a value reads it from stdin, or asks for it without echo, so it can stay out of shell history.

**What the vault stores:** the profile's names and values, as `{ values: { NAME: "value" } }`.

**Remote mode:** agents with a key that covers the profile receive every value in it. A write from a remote machine replaces the whole profile on the hub, so two machines writing at the same moment can lose one of the writes.

**What's needed:** nothing.

---

## RSS

**Code:** `src/plugins/rss/`

**Sign-in:** none. Reads public feeds by URL.

**What's needed:** nothing.

---

## MCP servers

`agentio mcp add <cmd> <url>` turns a remote MCP server (Streamable HTTP) into an agentio command: each tool becomes `agentio <cmd> <tool-name>`, with one flag per input property (kebab-case; enums, numbers, booleans and arrays are checked; objects take JSON or `@file`). Every tool command also takes `--input-json <json|@file>`, `--json` (structured result) and `--raw` (the whole MCP result). `agentio <cmd> tools` lists tools and their access, `agentio <cmd> call <tool> --input-json ...` calls one by its exact name, and `agentio <cmd> refresh [--accept-changes]` fetches the tool list again. `agentio mcp add` creates the command and signs in its first profile; `agentio mcp list` and `agentio mcp remove <cmd>` (once no profile is left) manage the commands. Every other profile is managed like any service's: `agentio <cmd> profile add|list|rename|remove` and `agentio profile reauth <cmd>`, so one command can hold several accounts on the same server. `agentio <cmd> profile add` takes the same sign-in flags as `mcp add`.

- **Protocol:** MCP 2026-07-28 first (`server/discover`, stateless, `_meta` protocol fields and the `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers); a server that refuses it gets 2025-11-25 (`initialize`, `Mcp-Session-Id`, DELETE on close). The era is stored per command.
- **OAuth:** a 401's `WWW-Authenticate` leads to the protected resource metadata (RFC 9728: the challenge's `resource_metadata`, then the path-aware and root well-known URLs), then the authorization server metadata (RFC 8414 and OpenID discovery, in the MCP spec's order; PKCE S256 support is required). The client is the one passed with `--client-id`/`--client-secret`, else the one stored for that issuer, else a Client ID Metadata Document when `AGENTIO_MCP_CLIENT_METADATA_URL` is set and the server supports it, else Dynamic Client Registration (`application_type` native, public client). The browser flow uses a `localhost` callback, PKCE S256, `state`, the RFC 8707 `resource` parameter on the authorize, token and refresh requests, and checks the RFC 9207 `iss` parameter. Discovered URLs must be https and may not point at private addresses unless the server itself is local. Tokens live in the vault and are refreshed automatically.
- **Headless sign-in (SSH, remote boxes):** `agentio mcp add <cmd> <url> --no-browser`, `agentio <cmd> profile add --no-browser` and `agentio profile reauth <cmd> --no-browser` print the authorization URL instead of opening a browser. Open it on any machine, approve, and the browser is sent to `http://localhost:<port>/callback?code=...&state=...&iss=...`. If that page cannot load because the browser is on another machine, copy the whole address bar contents and paste it at the `? Redirect URL (or code):` prompt; if the browser can reach this host (or the port is forwarded, `ssh -L`), the callback is taken directly. Whichever arrives first wins. The pasted URL gets the same checks as a direct callback: `state`, the RFC 9207 `iss`, PKCE and the RFC 8707 `resource` on the token request. A wrong `state` or `iss`, `error=access_denied`, a malformed URL or a bare code (which cannot be checked) fail with `AUTH_FAILED` and save nothing. The tokens and client are stored exactly as after a browser sign-in. Without the flag, agentio also falls back to the printed URL and the paste when no browser opener exists.
- **Other auth:** `--bearer <token>` for a static token, `--header "Name: value"` (repeatable) for API keys, nothing for public servers. The same flags work on `mcp add` and on `agentio <cmd> profile add`.
- **Storage:** the URL, protocol era and tool catalog are public config (`config.mcp.<cmd>`); tokens, client secrets and headers are per-profile secrets.
- **Read-only:** a `--read-only` profile runs only tools that declare `readOnlyHint: true`, plus those named with `--allow-tool`. Unannotated tools count as writes. After `refresh`, a tool that newly claims to be read-only stays held (treated as a write) until `refresh --accept-changes`.
- **Names:** a command name may not take a built-in command (`gmail`, `mcp`, `vault`, ...). Tool names that clash with `tools`, `call`, `refresh`, `profile` or `help` get a `-tool` suffix; schema properties that clash with `--profile`, `--json`, `--input-json`, `--raw`, `--help`, `--version` or `--timeout` become `--arg-<name>`.
- **Remote (hub) mode:** a machine with a hub token loads the MCP commands whose profiles its key reaches, and keeps a copy of each definition, fetched again only when it changes on the hub. The hub renews OAuth tokens and hands out the access or bearer token, never the refresh token or client secret. A key that may manage profiles can also run `mcp add`, `mcp remove`, `<cmd> refresh [--accept-changes]` and `<cmd> profile add`; the sign-in happens on that machine and the result is stored on the hub. A change to a server is accepted only from the version the machine read, so two machines never overwrite each other unseen. The hub admin UI shows each MCP server with its address, tools and held tools.
- **Limits:** the deprecated HTTP+SSE transport and stdio servers are not supported.

## Related

- [#94](https://github.com/plosson/agentio/issues/94): vault key slots, so agent keys can unlock the vault after a restart.
- [#95](https://github.com/plosson/agentio/issues/95): GitHub device flow, removing the GitHub secret.
- [#96](https://github.com/plosson/agentio/issues/96): Atlassian, bringing your own app and keeping the secret off users' machines.
- [#84](https://github.com/plosson/agentio/issues/84): the WhatsApp connector, with the daemon-owned connection described above.
- How to write a plugin: `docs/service-plugins.md` and `docs/plugin-sdk.md`.
