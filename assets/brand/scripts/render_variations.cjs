const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const root = path.resolve(__dirname, '..');

async function main() {
  const names = (await fs.readdir(path.join(root, 'variations')))
    .filter(name => name.endsWith('-app.svg'));
  for (const name of names) {
    const source = await fs.readFile(path.join(root, 'variations', name));
    const slug = name.replace('-app.svg', '');
    for (const size of [16, 32, 48, 64, 256, 1024]) {
      await sharp(source, { density: 144 }).resize(size).png()
        .toFile(path.join(root, 'variations', `${slug}-app-${size}.png`));
    }
  }
  const sheet = await fs.readFile(path.join(root, 'previews/variations.svg'));
  await sharp(sheet).png().toFile(path.join(root, 'previews/variations.png'));
  console.log('Six concepts and comparison sheet rendered.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
