// Render exploratory halftone assets with the established SVG rasterizer.
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const root = path.resolve(__dirname, '..');

async function main() {
  const files = (await fs.readdir(path.join(root, 'halftone')))
    .filter(name => name.endsWith('-mark-light-fine.svg'));
  for (const name of files) {
    const source = await fs.readFile(path.join(root, 'halftone', name));
    const slug = name.replace('-mark-light-fine.svg', '');
    for (const size of [32, 48, 64, 256]) {
      await sharp(source, { density: 144 }).resize(size).png()
        .toFile(path.join(root, 'halftone', `${slug}-mark-${size}.png`));
    }
  }
  const sheet = await fs.readFile(path.join(root, 'previews/halftone.svg'));
  await sharp(sheet).png().toFile(path.join(root, 'previews/halftone.png'));
  const layers = await fs.readFile(path.join(root, 'previews/gxp-layers.svg'));
  await sharp(layers).png().toFile(path.join(root, 'previews/gxp-layers.png'));
  await exportLargePngs();
  console.log('Six halftone concepts, comparison sheets and large PNG exports rendered.');
}

async function exportLargePngs() {
  for (const slug of ['01-strata', '06-gxp-layers']) {
    for (const theme of ['light', 'dark']) {
      for (const density of ['fine', 'coarse']) {
        for (const [kind, width] of [['mark', 1024], ['logo', 2048]]) {
          const name = `${slug}-${kind}-${theme}-${density}`;
          const source = await fs.readFile(path.join(root, 'halftone', `${name}.svg`));
          await sharp(source, { density: 288 }).resize(width).png()
            .toFile(path.join(root, 'halftone', `${name}-${width}.png`));
        }
      }
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
