# Claude artifacts: export and API notes

Investigated on 2026-12-16 with Claude Code 2.1.346. This integration uses
Anthropic's private hosted MCP endpoint, discovered in the installed CLI's
connection logs. It makes no model calls and does not launch Claude Code.

Commands live under `agentio claude artifacts`; their options and examples are
generated in `agentio docs` and `agentio claude artifacts --help`.

## Credentials

The commands use the existing `claude` profile resolver and `getFreshCredentials`,
so normal vault selection and remote hub access apply. `--profile` selects an
account when needed. There is no separate token file, browser-cookie reader,
local-login mode or credential-source switch.

The API requires an account OAuth token: sign in with
`agentio claude profile add --method account`, which runs the same OAuth flow
as `claude` and keeps its own refresh token (see the claude section of
[PLUGINS.md](PLUGINS.md)). The live read was verified with the full OAuth login
used by Claude Code, whose granted scopes included `user:profile`,
`user:mcp_servers` and `user:inference`; agentio asks for the same six scopes
as `claude`. This does not establish the minimum set. On 2026-12-19 an
inference-only token (refused by the profile endpoint for lacking scope) also
listed artifacts, so a `claude setup-token` token appears to be enough for
reads; writes with one are untested. API keys are rejected by this client.

## What is exposed

The MCP's `list_artifacts` supports title/description queries, page size and
cursors. `--all` follows every result page. Search can also return organization
matches separately as `shared_with_everyone` and mark a result
`search_incomplete`; JSON output preserves these fields.

`get_artifact` returns metadata, the current version and visibility (`owner`,
`users`, `org` or `public`). `read_file` with `paths: ["index.html"]` returns the
whole HTML as an embedded resource, typically base64. This is the preferred
export route: decode the resource bytes rather than rendering or reconstructing
the page.

`read_artifact` returns a JSON summary and HTML inside a randomly named
`<untrusted-document-…>` envelope. It may paginate even a document well below
1 MiB. Read every `next_offset`, remove only that call's envelope, concatenate
the parts without inserting newlines, and require the same version throughout.
The client uses this route if the whole-resource read reports an unsupported,
oversized or coauthored file that cannot be read in bulk. The text-read tool
still enforces its own access rules. Never save the warning text or the wrapper
as document content.

`delete_artifact` permanently deletes an owned artifact, including all versions
and files. Its arguments are `slug` (UUID) and `artifact_title` (exact current
title). The CLI requires `--confirm-title`, checks it against current metadata,
and enforces the profile's write permissions before calling the service.
Deletion is tested against a local test server, not a real user's artifact.

## Writing HTML artifacts

Creation publishes the complete UTF-8 HTML through `publish_version`, with a
title and a generic icon. New artifacts start private. Read input from the
explicitly selected file, or stdin when the file is `-`. HTML must begin with
`<!DOCTYPE html>` and fit within the upstream 16 MiB limit.

Full-document updates and targeted edits require `--base-version`: the version
of the content you read, shown by `info`, `get --json`, or the previous write's
receipt. The client checks that version against current metadata and sends it
to the server too, so another writer changing the artifact between those steps
still causes a conflict. It never replaces a stale version automatically.
Updates preserve the current title, runtime contract and sharing unless a new
title is explicitly supplied. They echo existing visibility as `shared_live`;
for public artifacts they also echo the existing title as `artifact_title`.
These fields acknowledge sharing and do not change it.

Targeted edits use `edit_version`. The edits file is a JSON array, for example:

```json
[{"old_text":"<p>Old text</p>","new_text":"<p>Revised text</p>"}]
```

Each old string must occur exactly once when its replacement is applied.
Replacements are committed together as one version, or none is published.
There may be 1–64 edits and at most 64 KiB of old text in total. An empty new
string deletes the matched text. `--path` selects a served text file instead of
`index.html`; it cannot be combined with a title change.

All three write operations enforce the normal profile/key write permissions.
Write requests are sent once. On a lost response or server failure, the write
may have completed: check the list or artifact metadata before trying again,
especially when creating a new artifact. A successful response may be a JSON
summary or a text receipt; the CLI preserves either.

The upstream `publish_files` tool also exists, but needs a client file-upload
transport. This implementation writes HTML inline through `publish_version`
and edits served text files through `edit_version`.

Creation, update, conflict handling and atomic edits are tested against a local
test server. Live verification to date covers reading and exporting, not
publishing into a real account.

Sharing management is **not exposed by this MCP**. Its initialization message
explicitly says it cannot change who can see an artifact or read view counts.
`publish_version.shared_live` confirms existing visibility; it does not change
permissions. Use Claude's Share dialog for permission changes. The `tools`
command lets you inspect the current upstream schemas if the service changes.

## Reproduce the API calls

Send JSON-RPC requests as HTTP POSTs to:

```text
https://api.anthropic.com/api/artifacts/mcp
```

The verified request headers are:

```text
Authorization: Bearer <account OAuth access token>
User-Agent: claude-code/2.1.346 (cli)
Content-Type: application/json
Accept: application/json, text/event-stream
MCP-Protocol-Version: 2025-11-25
```

The User-Agent matters: the same request with an ordinary custom-client agent
received HTTP 404. The `anthropic-beta`, `anthropic-version` and
`Accept-Encoding` headers were not required in the live test. The endpoint
answered stateless calls without issuing an MCP session ID. An MCP host can use
this URL and headers directly; no custom transport or model is inherently
required. External host integration beyond the raw protocol calls has not been
tested.

Discover tools with:

```json
{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}
```

Read metadata (the server resolves a Claude artifact URL to its UUID):

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_artifact","arguments":{"slug":"<artifact URL or UUID>"}}}
```

Download the original HTML:

```json
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"read_file","arguments":{"slug":"<UUID>","paths":["index.html"]}}}
```

Decode `result.content`'s resource `blob` as base64, or use its `text` field.
The preceding summary names the resource URI and byte count. Check that the
decoded byte count matches and that the version still matches the metadata.

MCP 2026-07-28 is also advertised by the server, but requires additional
per-request metadata and `Mcp-Method` headers. The integration explicitly uses
the older protocol verified above rather than relying on a host's default.

## Portability limits and live verification

The supplied artifact was a plain web page, not a collaboratively edited Claude
Doc. Its exported HTML matched Claude Code's saved HTML byte for byte:
107,190 bytes, SHA-256
`21bba11e07491dd247cf78db49bfb75a3050b292d27d424e2e93282f881834fc`.
It had no external resource references, network calls or declared runtime
capabilities. It can stand alone outside Claude.

For other artifacts, `files` enumerates supporting files; HTML export downloads
only `index.html`. Separate files, assets, databases, live connector calls and
other Claude runtime capabilities need their own migration. The `read_artifact`
schema excludes live collaborative documents; those use a separate Claude Docs
connector/export path. This private API can change independently of agentio.

Official context: [Claude Code artifacts](https://code.claude.com/docs/en/artifacts).
The endpoint and headers above are observed behavior, not a documented public API.
