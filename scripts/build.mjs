import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { build } from 'esbuild';

const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf-8'),
);

// The EVM SDK may be linked from a local checkout (file:) that carries its own
// node_modules/viem. Resolve every viem import from the CLI root so the bundle
// holds a single viem instance.
const cliRoot = fileURLToPath(new URL('..', import.meta.url));
const dedupeViem = {
  name: 'dedupe-viem',
  setup(b) {
    b.onResolve({ filter: /^viem(\/.*)?$/ }, (args) => {
      if (args.pluginData?.dedupeViem) return undefined;
      return b.resolve(args.path, { kind: args.kind, resolveDir: cliRoot, pluginData: { dedupeViem: true } });
    });
  },
};

const banner = `#!/usr/bin/env node
var _cw=console.warn;console.warn=function(){var s=arguments[0];if(typeof s==='string'&&s.includes('Failed to load bindings'))return;_cw.apply(console,arguments)};var _pe=process.emit;process.emit=function(e,a){if(e==='warning'&&a&&a.name==='DeprecationWarning')return false;return _pe.apply(this,arguments)};`;

await build({
  entryPoints: ['src/index.ts'],
  bundle: true,
  outfile: 'dist/index.cjs',
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  banner: { js: banner },
  define: {
    __BYREAL_CLI_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [dedupeViem],
});
