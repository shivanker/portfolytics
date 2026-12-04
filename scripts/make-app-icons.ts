/**
 * Renders the installable app's PNG icons (`src/lib/ui/app-icons.ts`) from the brand mark in
 * `src/app/icon.svg`:
 *
 *   npx tsx scripts/make-app-icons.ts
 *
 * Run it after changing the mark, its colours, or the list of icons, and commit the files it
 * writes. It reads nothing but the SVG and touches no database.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { APP_ICONS, type AppIcon } from "../src/lib/ui/app-icons";
import { colors } from "../src/lib/ui/tokens";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = readFileSync(resolve(root, "src/app/icon.svg"), "utf8");
const mark = /<g [\s\S]*<\/g>/.exec(source)?.[0];
if (!mark || !source.includes('viewBox="0 0 32 32" width="32" height="32"')) {
  console.error("src/app/icon.svg is not the 32 by 32 mark this script expects");
  process.exit(1);
}

function svg(icon: AppIcon): string {
  const sized = `viewBox="0 0 32 32" width="${icon.size}" height="${icon.size}"`;
  if (icon.shape === "tile") return source.replace('viewBox="0 0 32 32" width="32" height="32"', sized);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" ${sized}>`,
    `<rect width="32" height="32" fill="${colors["brand-bed"]}"/>`,
    `<g transform="translate(16 16) scale(${icon.markScale}) translate(-16 -16)">${mark}</g>`,
    "</svg>"
  ].join("");
}

for (const icon of APP_ICONS) {
  const image = sharp(Buffer.from(svg(icon)));
  const png = await (icon.shape === "bleed" ? image.flatten({ background: colors["brand-bed"] }) : image).png({ compressionLevel: 9 }).toBuffer();
  const path = resolve(root, icon.file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, png);
  console.log(`${icon.file}  ${icon.size}x${icon.size}  ${png.length} bytes`);
}
