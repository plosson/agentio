import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Compile agentio into a standalone single-file executable.
 *
 * Baileys 7.2+ brings two things a bare `bun build --compile` cannot handle alone:
 * - `better-sqlite3` is an optional peer dependency imported dynamically by
 *   `useSqliteAuthState` (unused by agentio, which keeps auth state in its own
 *   encrypted store), so it must be marked external.
 * - `baileys-core` loads `./wasm/simd.wasm` and `./wasm/nosimd.wasm` via
 *   `new URL(..., import.meta.url)` + `readFileSync`. Rewriting those to Bun
 *   `with { type: 'file' }` imports embeds both WASM files into `$bunfs` so the
 *   compiled binary runs with no `node_modules` on disk.
 */

const root = join(import.meta.dir, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };

let target: Bun.Build.Target | undefined;
let outfile = join(root, 'dist', 'agentio');
let version = pkg.version;

for (const arg of process.argv.slice(2)) {
  if (arg.startsWith('--target=')) target = arg.slice('--target='.length) as Bun.Build.Target;
  else if (arg.startsWith('--outfile=')) outfile = arg.slice('--outfile='.length);
  else if (arg.startsWith('--version=')) version = arg.slice('--version='.length);
  else throw new Error(`Unknown argument: ${arg}`);
}

const result = await Bun.build({
  entrypoints: [join(root, 'src', 'index.ts')],
  compile: target ? { target, outfile } : { outfile },
  minify: true,
  bytecode: true,
  define: { BUILD_VERSION: JSON.stringify(version) },
  external: ['better-sqlite3'],
  plugins: [
    {
      name: 'embed-baileys-core-wasm',
      setup(build) {
        build.onLoad({ filter: /baileys-core[/\\]dist[/\\]index\.js$/ }, (args) => {
          const src = readFileSync(args.path, 'utf8');
          const simdPattern = 'new URL("./wasm/simd.wasm", import.meta.url)';
          const nosimdPattern = 'new URL("./wasm/nosimd.wasm", import.meta.url)';
          if (!src.includes(simdPattern) || !src.includes(nosimdPattern)) {
            throw new Error(`embed-baileys-core-wasm: expected WASM URL patterns not found in ${args.path}`);
          }
          const contents =
            'import __baileysSimdWasm from "./wasm/simd.wasm" with { type: "file" };\n' +
            'import __baileysNosimdWasm from "./wasm/nosimd.wasm" with { type: "file" };\n' +
            src.replace(simdPattern, '__baileysSimdWasm').replace(nosimdPattern, '__baileysNosimdWasm');
          return { contents, loader: 'js' };
        });
      },
    },
  ],
});

if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
