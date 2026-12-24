// bun-types declares `*.html` as an HTMLBundle for Bun's HTML bundler, but with
// the `text` import attribute every one of these resolves to the file's
// contents, and `bun build --compile` embeds it. The casts reconcile the two.
import indexHtml from './index.html' with { type: 'text' };
import family from './family.css' with { type: 'text' };
import brand from './brand.css' with { type: 'text' };
import admin from './admin.css' with { type: 'text' };
import iconSvg from './icon.svg' with { type: 'text' };
import iconPng from './icon.png' with { type: 'file' };
// @ts-expect-error -- Bun imports this TypeScript file's source as text; it is transpiled below.
import modelSource from './model.ts' with { type: 'text' };
import icons from './app/icons.js' with { type: 'text' };
import core from './app/core.js' with { type: 'text' };
import unlock from './app/unlock.js' with { type: 'text' };
import profiles from './app/profiles.js' with { type: 'text' };
import machines from './app/machines.js' with { type: 'text' };
import connect from './app/connect.js' with { type: 'text' };
import overview from './app/overview.js' with { type: 'text' };
import authorize from './app/authorize.js' with { type: 'text' };
import access from './app/access.js' with { type: 'text' };
import settings from './app/settings.js' with { type: 'text' };
import usage from './app/usage.js' with { type: 'text' };
import main from './app/main.js' with { type: 'text' };
import { INSTALL_COMMAND } from '../install-guide';
import { isIpHost } from '../passkeys';
import { MCP_CMD_PATTERN } from '../../plugins/mcp/types';

const text = (source: unknown): string => source as string;

/** The vault icon: served at /ui/icon.svg (routes-ui.ts) for the favicon and the header. */
export const ICON_SVG = text(iconSvg);

/** The same icon as a 256×256 PNG, for clients that do not draw SVG: MCP icons, favicon crawlers. */
export const ICON_PNG_PATH: string = iconPng;

/** The family tokens, then the agentio brand values, then the admin's own rules. */
const styles = [family, brand, admin].map(text).join('\n');

// The page combines the exported helpers and their consumers into a single classic script.
export const classicScript = (part: string) => part.replace(/^export (?=(?:async )?function |const |let |class )/gm, '');

/**
 * model.ts as the page runs it: types stripped by Bun's transpiler, and its
 * `export` keywords dropped, since the page's script is a classic script that
 * shares one scope with the screens.
 */
export const MODEL_SCRIPT = classicScript(new Bun.Transpiler({ loader: 'ts' }).transformSync(text(modelSource)));

/** Order matters: the server's isIpHost and MCP name rule are handed over as source (one definition); the screens use the model, the icons and core; main boots last. The gate draws the vault icon inline. */
export const PAGE_SCRIPT = [`const VAULT_ICON = ${JSON.stringify(ICON_SVG)};`, `const INSTALL_COMMAND = ${JSON.stringify(INSTALL_COMMAND)};`, `const isIpHost = ${isIpHost.toString()};`, `const MCP_CMD_PATTERN = ${MCP_CMD_PATTERN.toString()};`, ...[MODEL_SCRIPT, icons, core, unlock, profiles, machines, connect, overview, authorize, access, settings, usage, main].map(classicScript)].join('\n');

/**
 * The admin page with its style and script inlined. Function replacers keep
 * `$` sequences in the sources from being read as replacement patterns.
 * `__CSP_NONCE__`, `__PLUGIN_METADATA__` and `__VERSION__` stay for routes-ui.ts to fill per request.
 */
export const INDEX_HTML = text(indexHtml)
  .replace('/*__STYLES__*/', () => styles)
  .replace('//__SCRIPT__', () => PAGE_SCRIPT);
