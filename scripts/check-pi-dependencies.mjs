import { existsSync, readFileSync } from 'node:fs';

// Pi 1.10.0 no longer ships the old shrinkwrap. Never edit installed code or lockfiles.
const agent = '@earendil-works/pi-coding-agent';
const reviewed = new Map([
  [agent, '1.10.0'],
  ['@earendil-works/pi-ai', '1.10.0'],
  ['@earendil-works/pi-schema', '1.10.0'],
  ['brace-expansion', '5.0.12'],
  ['minimatch', '11.0.13'],
  ['undici', '8.12.4'],
]);
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const lock = json('package-lock.json').packages;
if (existsSync(`node_modules/${agent}/npm-shrinkwrap.json`)) throw new Error('Review the new Pi shrinkwrap');
for (const [name, version] of reviewed) {
  const dir = `node_modules/${name}`;
  if (lock[dir]?.version !== version || json(`${dir}/package.json`).version !== version)
    throw new Error(`Review dependency change: expected ${name}@${version}`);
  if (Object.keys(lock).some(key => key.endsWith('/' + dir)) || existsSync(`node_modules/${agent}/${dir}`))
    throw new Error(`Review unexpected nested dependency: ${name}`);
}
console.log('Pi dependency versions match the reviewed lockfile entries.');
