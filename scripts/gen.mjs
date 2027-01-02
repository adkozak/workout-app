// Bundles the shared TypeScript logic for the two places that can't import it:
//   apps-script/live.js  live-session merging for the Apps Script backend (committed, pushed by clasp)
//   watch/lib/shared.js  session/plates/stats/live logic for the Zepp OS watch app (gitignored)
//   watch/lib/zml-*.js   the Zepp messaging library with its memory leak fixed (gitignored)
// Usage: node scripts/gen.mjs [apps-script|watch]   (no argument: both)

import { build } from 'esbuild';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

export const targets = {
  'apps-script': {
    entryPoints: ['src/live.ts'],
    bundle: true,
    format: 'iife',
    globalName: 'Live',
    // Apps Script V8 handles modern syntax; es2019 keeps the output plain.
    target: 'es2019',
    outfile: 'apps-script/live.js',
    banner: { js: '// GENERATED from src/live.ts by `node scripts/gen.mjs`. Do not edit.' },
  },
  watch: {
    stdin: {
      contents: ['session', 'stats', 'plates', 'live', 'api'].map((m) => `export * from './src/${m}.ts';`).join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    // The watch runs QuickJS; lowering ?. and ?? keeps the Zepp compiler happy on every firmware.
    target: 'es2019',
    outfile: 'watch/lib/shared.js',
    banner: { js: '// GENERATED from src/*.ts by `node scripts/gen.mjs`. Do not edit.' },
  },
};

export function buildTarget(name, write = true) {
  return build({ ...targets[name], absWorkingDir: root, write, logLevel: write ? 'warning' : 'silent' });
}

/**
 * Zepp's messaging library (@zeppos/zml) leaves objects pointing at each other after every
 * request, holding the whole answer. QuickJS frees those only in a rare full clean-up, so a
 * sync every few seconds filled the watch's memory and it restarted after about 30 minutes.
 * These copies let go of them right away.
 */
const ZML_FIXES = {
  app: [
    ['e.cancel=()=>{e.canceled=!0,e.reject(new Error("Task canceled"))}', '0', 1], // unused, and a loop
    ['this.sessionMgr.destroy(s)', '(this.sessionMgr.destroy(s),s=null)', 2],
  ],
  page: [['e.cancel=()=>{e.canceled=!0,e.reject(new Error("Task canceled"))}', '0', 1]],
};

export function patchZml() {
  for (const [name, fixes] of Object.entries(ZML_FIXES)) {
    const src = `${root}watch/node_modules/@zeppos/zml/dist/zml-${name}.js`;
    if (!existsSync(src)) return console.log('watch/lib/zml-*.js skipped: run `npm run watch:install` first');
    let code = readFileSync(src, 'utf8');
    for (const [from, to, times] of fixes) {
      if (code.split(from).length - 1 !== times) throw new Error(`zml-${name}.js changed, check the leak fix in scripts/gen.mjs: ${from.slice(0, 50)}`);
      code = code.replaceAll(from, to);
    }
    writeFileSync(`${root}watch/lib/zml-${name}.js`, `// GENERATED from @zeppos/zml by \`node scripts/gen.mjs\`. Do not edit.\n${code}`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const which = process.argv[2] ? [process.argv[2]] : Object.keys(targets);
  for (const name of which) await buildTarget(name);
  if (which.includes('watch')) patchZml();
}
