import { appendFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const targets = {
  '@byreal-io/byreal-cli': { repository: 'byreal-git/byreal-agent-skills', branch: 'main', prefix: 'v' },
  '@byreal-io/byreal-cli-realclaw': { repository: 'byreal-git/byreal-agent-skills', branch: 'openclaw', prefix: 'realclaw-v' },
  '@byreal-io/byreal-sdk': { repository: 'byreal-git/byreal-sdk', branch: 'main', prefix: 'v' },
};
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const target = targets[pkg.name];
if (!target) throw new Error(`Unsupported release package: ${pkg.name}`);

function run(command, args, capture = false) {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed${capture ? `: ${result.stderr}` : ''}`);
  return result.stdout?.trim();
}

if (!/^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(pkg.version)) {
  throw new Error(`Expected a stable or beta version, got ${pkg.version}`);
}
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
if (lock.name !== pkg.name || lock.version !== pkg.version || lock.packages[''].name !== pkg.name || lock.packages[''].version !== pkg.version) {
  throw new Error('package.json and package-lock.json must have matching names and versions');
}
const repository = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
if (repository !== `git+https://github.com/${target.repository}.git`) {
  throw new Error(`repository.url must be git+https://github.com/${target.repository}.git`);
}
for (const [name, spec] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
  if (/^(file|link|workspace):/.test(spec)) throw new Error(`Release cannot use local dependency ${name}: ${spec}`);
}

const mode = process.argv[2];
if (mode === 'stable' || mode === 'beta') {
  if (run('git', ['branch', '--show-current'], true) !== target.branch) {
    throw new Error(`${pkg.name} releases must be prepared on ${target.branch}`);
  }
  if (run('git', ['status', '--porcelain'], true)) throw new Error('Commit all changes before preparing a release');
  // Publishing happens in Actions. Push only the selected branch and its new tag.
  run('npm', ['version', mode === 'stable' ? 'patch' : 'prerelease',
    ...(mode === 'beta' ? ['--preid=beta'] : []), `--tag-version-prefix=${target.prefix}`]);
  const updated = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  run('git', ['push', '--atomic', 'origin', `HEAD:refs/heads/${target.branch}`, `refs/tags/${target.prefix}${updated.version}`]);
} else if (mode === 'check') {
  if (process.env.EXPECTED_PACKAGE !== pkg.name) throw new Error('Package name does not match this release workflow');
  if (process.env.GITHUB_REPOSITORY !== target.repository) throw new Error('Unexpected GitHub repository');
  const tag = `${target.prefix}${pkg.version}`;
  const event = process.env.GITHUB_EVENT_NAME;
  const dryRun = event === 'workflow_dispatch';
  if (event === 'push') {
    if (process.env.GITHUB_REF_TYPE !== 'tag' || process.env.GITHUB_REF_NAME !== tag) {
      throw new Error(`Release tag must exactly match package version: ${tag}`);
    }
    run('git', ['merge-base', '--is-ancestor', 'HEAD', `origin/${target.branch}`]);
  } else if (dryRun) {
    if (process.env.GITHUB_REF_TYPE !== 'branch' || process.env.GITHUB_REF_NAME !== target.branch) {
      throw new Error(`Run manual validation on the ${target.branch} branch`);
    }
  } else {
    throw new Error(`Unsupported release event: ${event}`);
  }
  const npmTag = pkg.version.includes('-') ? 'beta' : 'latest';
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `npm_tag=${npmTag}\ndry_run=${dryRun}\n`);
  console.log(`${pkg.name}@${pkg.version}: ${dryRun ? 'validation only' : 'tag release'}, npm tag ${npmTag}`);
} else {
  throw new Error('Usage: node scripts/release.mjs stable|beta|check');
}
