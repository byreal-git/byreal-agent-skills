// Refuse to publish while a dependency points at a local checkout (file: / link:).
// The EVM SDK is linked locally until it is published to npm.
import { readFileSync } from 'fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));
const local = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })
  .filter(([, spec]) => /^(file|link):/.test(spec));

if (local.length > 0) {
  console.error('Refusing to publish: local dependencies must be replaced with published versions first:');
  for (const [name, spec] of local) console.error(`  ${name}: ${spec}`);
  process.exit(1);
}
