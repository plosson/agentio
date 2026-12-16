# agentio

**Run LLM agent workflows in GitHub Actions. No servers. No Zapier. Just cron.**

agentio is a CLI that lets LLM agents interact with Gmail, Slack, JIRA, Google Chat, and RSS feeds. Designed for CI/CD pipelines and scheduled automation.

## Why agentio?

You want your AI agent to:
- Send a daily Slack summary of unread emails
- Monitor RSS feeds and post to Slack
- Update JIRA tickets based on email threads
- Run on a schedule, without managing servers

**agentio makes this trivial.** Authenticate once locally, export your config as a single encrypted file, and run anywhere — GitHub Actions, GitLab CI, or any CI/CD platform.

## Quick Example

List your unread emails, then read one as plain text:

```bash
# List the 5 most recent unread messages (id, sender, subject, snippet)
agentio gmail list --query "is:unread" --limit 5

# Read one by id — body only, no headers
agentio gmail get <message-id> --format text --body-only
```

Everything is a plain CLI command, so you can pipe, script, or hand it to an agent:

```bash
# Send a Slack message
agentio slack send "Deploy finished ✅"

# Search JIRA
agentio jira search --jql "assignee = currentUser() AND status = 'In Progress'"

# Upload a file to Google Drive
agentio gdrive put ./report.pdf --folder <folder-id>
```

### Run it in a GitHub workflow

The same commands work in CI. Authenticate once locally, export your config as an
encrypted file, store it as a secret, and run anywhere:

```yaml
# .github/workflows/inbox-triage.yml
name: Inbox Triage
on:
  workflow_dispatch:

jobs:
  triage:
    runs-on: ubuntu-latest
    env:
      AGENTIO_CONFIG: ${{ secrets.AGENTIO_CONFIG }}
      AGENTIO_KEY: ${{ secrets.AGENTIO_KEY }}
    steps:
      - run: curl -LsSf https://houlahop.com/agentio/install | sh
      - run: agentio vault import
      - run: |
          agentio gmail list --query "is:unread" --limit 5
          agentio slack send "Inbox checked ✅"
```

## Install

**macOS / Linux:**
```bash
curl -LsSf https://houlahop.com/agentio/install | sh
```

**Windows (PowerShell):**
```powershell
iwr -useb https://houlahop.com/agentio/install.ps1 | iex
```

<details>
<summary><strong>Other methods</strong> (Homebrew, Scoop, npm)</summary>

**Homebrew (macOS/Linux):**
```bash
brew tap plosson/agentio
brew install agentio
```

**Scoop (Windows):**
```powershell
scoop bucket add agentio https://github.com/plosson/scoop-agentio
scoop install agentio
```

**npm / bun:**
```bash
npx @plosson/agentio --help
# or global install
npm install -g @plosson/agentio
```

agentio is a Bun program: the published package ships TypeScript sources and
runs under `bun`, so this route needs [Bun](https://bun.sh) already on your
PATH. npm will install it happily without Bun and then fail on first run. The
standalone installers above embed the runtime and have no such requirement.

</details>

## Setup: Authenticate Once, Run Anywhere

### 1. Authenticate locally

```bash
# Add your Gmail account (opens browser for OAuth)
agentio gmail profile add

# Add Slack webhook
agentio slack profile add

# Add any other services you need...
```

**On a remote or headless machine**, `profile add` cannot open a browser, and the
OAuth redirect points at *that* host's localhost, which your laptop's browser
cannot reach. The flow handles this: it prints the URL, tells you it could not
open a browser, and waits. Open the URL on your own machine, approve access, and
when the redirect fails to load, paste the address bar contents back into the
terminal. The code is in the URL, so the failed page is expected.

### 2. Export your config

```bash
agentio vault export
# Outputs:
#   ✓ Exported to agentio.config
#   ✓ Encryption key: abc123...
#
# Store BOTH in your CI/CD secrets!
```

All credentials are encrypted with AES-256-GCM. The export file is useless without the key.

**Note:** GitHub secrets are limited to 48KB per secret. Only add the profiles you need for your workflow to keep the exported config small.

### 3. Add to GitHub Secrets

| Secret | Value |
|--------|-------|
| `AGENTIO_CONFIG` | Base64-encoded contents of `agentio.config` |
| `AGENTIO_KEY` | The encryption key from export |

```bash
# Get base64 for GitHub secret
cat agentio.config | base64
```

### 4. Use in your workflow

```yaml
env:
  AGENTIO_CONFIG: ${{ secrets.AGENTIO_CONFIG }}
  AGENTIO_KEY: ${{ secrets.AGENTIO_KEY }}

steps:
  - run: agentio vault import  # Auto-detects env vars
  - run: agentio gmail list --limit 10
```

Done. Your agent can now access all your services securely in CI/CD.

## Services

| Service | Auth | Commands |
|---------|------|----------|
| **Gmail** | OAuth | `list`, `get`, `search`, `send`, `draft`, `reply`, `archive`, `mark`, `attachment`, `export` |
| **Slack** | Webhook/User token | `send`, `messages`, `download`, `attachments`, `users`, `channels` |
| **WhatsApp** | Linked device, through the daemon | `status`, `conversations`, `send`, `read`, `download`, `contacts` |
| **Google Chat** | Webhook/OAuth | `send`, `list`, `get` |
| **JIRA** | OAuth | `projects`, `search`, `get`, `users search`, `users get`, `comment`, `transitions`, `transition` |
| **Revolut** | Certificate + OAuth | `accounts`, `transactions`, `transaction`, `counterparties`, `pay` (drafts only), `drafts`, `links` |
| **Discourse** | API Key | `list`, `get`, `categories` |
| **Kite** | Browser sign-in | `publish`, `get`, `list`, `delete`, `versions list/get`, `canvas create/get/outline/ops/add/update/move/resize/delete/connect/disconnect/versions/restore`, `views`, `share show/add/remove/public/private/expiry`, `comments list/add/reply/resolve/reopen` |
| **Apple Notes** | API Key | `folders`, `list`, `search`, `get`, `create`, `update`, `delete` |
| **Graphiti memory** | Server URL + bearer token | `add`, `search`, `entity`, `episodes`, `forget` |
| **MeTube** | Server URL + HTTP basic auth | `get`, `list`, `status`, `fetch`, `delete`, `clear` |
| **Higgsfield** | API key (`id:secret`) | `run`, `estimate`, `upload`, `status`, `fetch`, `cancel`, `delete`, `list` |
| **Recommand** | API key (basic auth) | `companies`, `documents` (`inbox`, `last`, `next-number`, `download`, `render`), `send` (`invoice`, `credit-note`, `document`), `peppol`, `customers`, `suppliers`, `labels`, `webhooks`, `playground` |
| **Picsi.Ai** | Browser sign-in or Picsi session token | See `agentio picsi --help` |
| **Secrets** | None | `set`, `get`, `list`, `unset`, `import`, `exec` |
| **Falco** | Password + 2FA | `peppol list`, `peppol get`, `peppol sync`, `peppol mark-paid`, `invoices sync` |
| **RSS** | None | `articles`, `get`, `info` |

## Usage Examples

<details>
<summary><strong>Gmail</strong></summary>

```bash
# List recent emails
agentio gmail list --limit 10

# Search
agentio gmail search --query "from:boss@company.com is:unread"

# Get specific email
agentio gmail get <message-id>

# Send (body from stdin works great with LLMs)
echo "Generated by my agent" | agentio gmail send --to user@example.com --subject "Daily Report"

# Draft, then update the same draft (it keeps its draft ID and thread)
agentio gmail draft --to user@example.com --subject "Proposal" --body-file ./v1.txt
agentio gmail draft r-1234567890 --to user@example.com --subject "Proposal" --body-file ./v2.txt
# Each run prints a Gmail web link to the draft that stays valid across
# updates. Gmail doesn't refresh open tabs: close any compose window open on
# the draft, then reload.

# Download attachments
agentio gmail attachment <message-id> --output ./downloads

# Export as PDF
agentio gmail export <message-id> --output email.pdf
```

</details>

<details>
<summary><strong>Slack</strong></summary>

```bash
# Send message
agentio slack send "Deployment complete ✓"

# Send rich Block Kit message
agentio slack send --json blocks.json

# With a user-token profile: post to a channel, or DM a member (@handle, email or user id)
agentio slack send --profile acme --channel "#deploys" "Release 1.2 is out"
agentio slack send --profile acme --channel @jane "Can you review the PR?"

# Read everything since Monday (user token), also from public channels you never
# joined; read-only: nothing is joined or marked read
agentio slack messages --since 2026-10-26 --include-public --json

# Download one file, or every file shared in a channel, with a manifest
agentio slack download F0123ABCDEF --out ./files/
agentio slack attachments --channel eng --since 2026-10-01 --out ./eng-files
```

In `slack messages --json`, each conversation has `isMember`; each message has a
`permalink` and its author's `realName` and `displayName`; each file is
`{id, name, mimetype, size, urlPrivateDownload, permalink}`. Links read
`label (url)`; `--raw` keeps Slack's markup.

</details>

<details>
<summary><strong>WhatsApp</strong></summary>

WhatsApp goes through an unofficial library, and Meta can ban a number used for automation: use a dedicated number. The daemon holds the connection, so start it first.

```bash
# In another terminal: the daemon runs in the foreground
agentio daemon start

# Link the account: scan the QR code, or add --phone +33612345678 for a code
agentio whatsapp profile add --profile work

# What is waiting to be read
agentio whatsapp conversations --unread-only

# Read without sending blue ticks; each message shows its ID, and media its type
agentio whatsapp read "Alice Martin" --no-read-receipts

# Save one photo, video, voice note, document or sticker, by message ID
agentio whatsapp download "Alice Martin" 3EB0C431D5F2A7B8E9F1 --out ./media/

# Or save every file shown while reading
agentio whatsapp read "Alice Martin" --no-read-receipts --download-media ./media

# Send
agentio whatsapp send +33612345678 "On my way"
```

</details>

<details>
<summary><strong>JIRA</strong></summary>

```bash
# List projects
agentio jira projects

# Search issues
agentio jira search --project MYPROJ --status "In Progress"
agentio jira search --jql "assignee = currentUser() AND status != Done"

# Backfill: every match, page by page, as JSON (accountIds, created, resolutionDate, parent, ...)
agentio jira search --jql "updated >= 2026-07-01 ORDER BY key" --limit all --json > issues.json

# Get issue details (add --changelog for status history, --comments, --fields customfield_10016)
agentio jira get PROJ-123
agentio jira get PROJ-123 --changelog --json

# Find a user's accountId
agentio jira users search alice@example.com --json

# Add comment
agentio jira comment PROJ-123 "Automated update from CI"

# Transition issue
agentio jira transitions PROJ-123  # see available transitions
agentio jira transition PROJ-123 <transition-id>
```

</details>

<details>
<summary><strong>RSS</strong></summary>

```bash
# List articles (auto-discovers feed URL)
agentio rss articles https://simonwillison.net --limit 10

# Filter by date
agentio rss articles https://blog.example.com --since 2025-01-01

# Get full article
agentio rss get https://simonwillison.net <article-url>
```

</details>

## Multi-Profile Support

Manage multiple accounts per service:

```bash
# Add named profiles
agentio gmail profile add --profile work
agentio gmail profile add --profile personal

# Use specific profile
agentio gmail list --profile work

# List profiles, sorted by name
agentio gmail profile list
```

`<service> profile list` prints every profile, sorted by name. A profile whose
credentials cannot be read (for example an expired token the hub cannot
refresh) shows its error on its own line, and the list goes on:

```
bdemahieu@example.com - bdemahieu@example.com
leo@example.com - ERROR TOKEN_EXPIRED: Re-authentication is needed on the vault host: ...
work@example.com - work@example.com
```

It exits 0 either way; add `--strict` to exit non-zero (with the first failing
profile's error code) when any profile failed.

Give a profile a description so an agent can tell which one to use. It ends
the profile's line in `agentio profile list`, `<service> profile list` and
`agentio status`, and the hub sends it to remote machines. Only the hub owner
sets it: from the CLI, or on the profile's page in the admin UI.

```bash
agentio profile add gmail --profile work --description "Work mail; use for anything about customers"
agentio gmail profile update --profile work --description "Work mail, read only"
agentio gmail profile update --profile work --description ""   # remove it
```

A description is one line of at most 300 characters.

## Workflow Examples

The [`examples/`](./examples) folder contains ready-to-use workflows. Here's how it works:

### Daily Email Briefing → Slack

```yaml
name: Daily Briefing
on:
  schedule:
    - cron: '0 7 * * 1-5'  # Weekdays at 7 AM UTC

jobs:
  briefing:
    runs-on: ubuntu-latest
    env:
      AGENTIO_CONFIG: ${{ secrets.AGENTIO_CONFIG }}
      AGENTIO_KEY: ${{ secrets.AGENTIO_KEY }}
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
    steps:
      - uses: actions/checkout@v4
      - run: curl -LsSf https://houlahop.com/agentio/install | sh
      - run: npm install -g @anthropic-ai/claude-code
      - run: agentio vault import
      - run: claude plugin marketplace add https://github.com/plosson/agentio
      - run: claude plugin install agentio-gmail@agentio --scope project
      - run: claude plugin install agentio-slack@agentio --scope project
      - run: claude -p "$(cat prompt.md)" --max-turns 30 --dangerously-skip-permissions
```

The magic is in `prompt.md` — Claude reads your emails via the agentio plugin, analyzes them, and posts a summary to Slack:

```markdown
# Daily Email Briefing

1. Fetch unread emails from the last 24 hours using agentio-gmail
2. Categorize by urgency: Urgent / Important / FYI
3. Generate a morning briefing with one-line summaries
4. Send to Slack using agentio-slack
```

See [`examples/daily-briefing/`](./examples/daily-briefing) for the complete working example.

## Claude Code Integration

agentio includes skills for [Claude Code](https://claude.ai/download) that let Claude directly read your email, post to Slack, or query JIRA during conversations.

**Install skills:**

```bash
claude plugin marketplace add https://github.com/plosson/agentio
claude plugin install agentio-gmail@agentio --scope project
claude plugin install agentio-jira@agentio --scope project
```

**Then in Claude Code:**

> "Summarize my unread emails and post a summary to Slack"

Claude uses the installed skills to fetch emails and send the summary — no manual commands needed.

**Make every session aware of agentio:** a hub also serves an MCP endpoint. Its
instructions tell the model what agentio is, which services it covers, and to
use the `agentio` CLI for all of them; its one tool, `install_agentio`, gives
the steps to install agentio and connect it to that hub. It holds no secret and
needs no sign-in: the CLI does the work, the MCP only makes the model aware of it.

```bash
claude mcp add --transport http agentio https://<your-hub>/mcp
```

## Design Principles

- **Structured output** — Text output optimized for LLM parsing
- **Stdin support** — Pipe content to commands (`echo "msg" | agentio slack send`)
- **Single config export** — One encrypted file + key = full portability
- **Multi-profile** — Multiple accounts per service
- **No runtime dependencies** — Single binary, runs anywhere

## License

MIT
