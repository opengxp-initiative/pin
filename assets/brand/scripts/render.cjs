// Render vector masters without touching application dependencies.
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const root = path.resolve(__dirname, '..');

async function render(source, output, size) {
  const input = await fs.readFile(path.join(root, source));
  await sharp(input, { density: 144 }).resize(size).png()
    .toFile(path.join(root, output));
}

async function main() {
  for (const size of [16, 32, 48, 64]) {
    const source = size === 16 ? 'icons/favicon.svg' : 'masters/pin-browser-icon.svg';
    await render(source, `icons/favicon-${size}.png`, size);
  }
  await render('masters/pin-touch-icon.svg', 'icons/apple-touch-icon.png', 180);
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
    await render('masters/pin-app-icon.svg', `icons/pin-app-${size}.png`, size);
  }
  await render('masters/pin-app-icon.svg', 'icons/pin-app-icon.png', 1024);
  for (const name of ['contact-sheet', 'exploration']) {
    await render(`previews/${name}.svg`, `previews/${name}.png`, 1600);
  }
  await render('previews/small-icons.svg', 'previews/small-icons.png', 1040);
  await render('previews/selected-pair.svg', 'previews/selected-pair.png', 1200);
  await render('previews/jig-sizes.svg', 'previews/jig-sizes.png', 1200);
  for (const name of ['pin', 'opengxp', 'jig']) {
    for (const theme of ['light', 'dark']) {
      await render(`logos/${name}-mark-${theme}.svg`,
        `icons/${name}-mark-${theme}-256.png`, 256);
    }
  }
  for (const theme of ['light', 'dark', 'mono-black', 'mono-white']) {
    await render(`icons/opengxp-small-${theme}.svg`, `icons/opengxp-small-${theme}.png`, 16);
    await render(`icons/opengxp-compact-${theme}.svg`, `icons/opengxp-compact-${theme}.png`, 32);
  }
  console.log('PNG exports rendered.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
