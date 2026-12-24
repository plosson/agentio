# agentio — repository guide

## What this is

A CLI that gives LLM agents access to communication, productivity and tracking
services — Gmail, Google Drive/Docs/Calendar, Slack, JIRA, GitHub,
Dropbox, Revolut, SQL and more — as plain commands that pipe and script.

Three ideas hold it together:

- **Profiles.** Every service supports multiple named accounts.
- **One encrypted vault.** All configuration and credentials live in a single
  passphrase-encrypted file, so they travel between machines as one artifact.
- **A daemon.** A long-lived HTTP process serves credentials to remote agents
  that have no vault of their own, and hosts the admin UI.

So the CLI runs in one of two modes:

- **Local mode.** The machine owns a vault, unlocked with the passphrase.
  `~/.config/agentio/vault.path` points to it (`src/vault/pointer.ts`).
- **Remote mode.** The machine has no vault. A token names a hub (a daemon in
  local mode) and a key, and every profile or credential read is an HTTPS call
  to that hub. Adding a profile is the only write. The token comes from
  `AGENTIO_TOKEN`, else from `~/.config/agentio/token`, which `agentio login`
  writes; the env var wins (`src/auth/remote.ts`).

A token, if present, puts the CLI in remote mode; otherwise it is in local mode.

Bun and TypeScript throughout, with Commander.js for the CLI.

## Running and building

| Command | What it does |
| --- | --- |
| `bun run dev [args]` | Run the CLI from source, with its own vault in `.dev-home/` (`AGENTIO_HOME`) |
| `bun run lint` | Check JavaScript and TypeScript for Biome errors, as CI does |
| `bun run format <paths...>` | Format selected files with Biome |
| `bun run typecheck` | `tsc --noEmit` over both source and tests |
| `bun test --timeout 30000` | Run the test suite (`bun run test` uses the same timeout) |
| `bun run build` | JS bundle to `dist/index.js` |
| `bun run build:native` | Single-file native executable |

The bundle targets `bun`, not node — the code uses Bun-native APIs (`Bun.serve`,
`Bun.spawn`, `SQL` from `bun`), so a node target will not run.

## Command reference

Don't transcribe the command list into documentation; it is generated and
always current:

- `agentio --help` and `agentio <service> --help`
- `agentio docs [--format markdown|json]` — the full reference, written for LLMs

## `docs --format json` is a contract

The SDKs (plosson/agentio-sdk) and agentio-slack generate code and forms from
`agentio docs --format json`. It lists every visible command with its arguments,
options, `group` (service, profile, meta) and `output` (json, text, events),
plus the error codes. An error code's exit code is its usual one; a command may
document its own (`jev yesno` exits 0 for yes, 1 for no, and 6 for an error that
would otherwise exit 1). Declare JSON output with `addJsonOption`, and an event
command with its third argument. Changing the shape of this JSON (renaming
or removing a field, changing a meaning) means bumping `DOCS_FORMAT_VERSION`
in `src/commands/docs.ts`; adding a field does not.

## Source layout

| Path | Contents |
| --- | --- |
| `src/index.ts`, `src/cli.ts` | Entry point and program assembly |
| `src/plugins/<service>/` | One folder per service; Google services nest under `src/plugins/google/` |
| `src/plugins/registry.ts` | The catalog every service plugin registers through |
| `src/commands/` | Commands that aren't a service: vault, key, daemon, status, login, doctor |
| `src/auth/`, `src/config/`, `src/vault/` | Credentials, profiles, encrypted storage |
| `src/daemon/` | HTTP daemon: health, credential API, admin UI |
| `src/utils/`, `src/types/` | Shared helpers and types |
| `tests/` | Mirrors the source tree |
| `docs/`, `examples/`, `docker/` | Documentation, runnable examples, container image |
| `dist/` | Build output (generated) |

## Adding a service

Services are in-tree plugins. The contract a plugin implements and the
step-by-step for adding one are in `docs/service-plugins.md` — follow that
rather than a copy of it here.

Whenever you add, remove or change a plugin's authentication (sign-in flow, scopes, app or key setup), update `docs/PLUGINS.md` and its "Last reviewed" date in the same change.

## Conventions

- TypeScript, ES modules, 2-space indentation, single quotes, semicolons.
- Use `bun run format <paths...>` on files you intend to format. With no paths,
  it rewrites all included files. Formatting is optional in CI.
- Run `bun run biome lint <paths...>` to see warnings too.
- File names are lowercase and kebab-case.
- Throw `CliError(code, message, suggestion)` for anything a user will see.
- Results go to stdout in a form an LLM can read; progress and errors to stderr.
  Formatting helpers live next to each plugin.

## Testing

- `bun test --timeout 30000`. Tests live under `tests/`, mirroring `src/`.
- Point `HOME` at a `mkdtemp` directory in any test that touches the vault. The
  suite refuses vault writes outside the OS temp directory, which is what keeps
  a test run from reaching a real vault.

## Commits and pull requests

- Conventional Commits: `feat:`, `fix:`, `chore:`, `refactor:`.
- PRs carry a brief summary and rationale, linked issues, updated docs or
  examples when behaviour changes, and usage examples for new commands.

## Secrets

Never commit vault files, exported configs, or tokens. A vault export is
encrypted but is still a secret.
