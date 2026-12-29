import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';

await mkdir('secrets', { recursive: true, mode: 0o700 });
const names = ['PIN_DB_PASSWORD', 'PIN_APP_DB_PASSWORD', 'PIN_BOOTSTRAP_PASSWORD'];
const contents = names.map(name => `${name}=${randomBytes(24).toString('hex')}`).join('\n') + '\n';

// Existing files are never replaced. The content KEK especially: a new key cannot open existing chat content.
async function createOnce(path, data) {
  try {
    await writeFile(path, data, { mode: 0o600, flag: 'wx' });
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  }
}

const created = [
  (await createOnce('secrets/deploy.env', contents)) && 'deploy.env',
  (await createOnce('secrets/deepseek', '')) && 'deepseek',
  // Content key-encryption key: 32 random bytes, never printed. Back it up separately from the database.
  (await createOnce('secrets/content-kek', randomBytes(32))) && 'content-kek',
  // Bearer token the app presents to the extraction worker; the worker is given only its SHA-256 (deploy.env).
  (await createOnce('secrets/extract-token', randomBytes(32).toString('hex'))) && 'extract-token',
].filter(Boolean);
await recordExtractDigest();
console.log(
  `Created under secrets/: ${created.join(', ') || 'nothing (all present)'}. Existing configuration is never replaced. Configure the provider secret separately before hosted inference.`,
);

// Appends PIN_EXTRACT_TOKEN_SHA256 to deploy.env when missing (a key is added, none is replaced).
async function recordExtractDigest() {
  const env = await readFile('secrets/deploy.env', 'utf8');
  if (/^PIN_EXTRACT_TOKEN_SHA256=/m.test(env)) return;
  const token = (await readFile('secrets/extract-token', 'utf8')).trim();
  const digest = createHash('sha256').update(token).digest('hex');
  await appendFile('secrets/deploy.env', `${env.endsWith('\n') ? '' : '\n'}PIN_EXTRACT_TOKEN_SHA256=${digest}\n`);
  console.log('Added PIN_EXTRACT_TOKEN_SHA256 to secrets/deploy.env.');
}
