// Builds public/puffle-loader from scripts/puffle-loader.svg: npx tsx scripts/build-puffle-loader.mjs (in console/)
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { PUFFLE_LOADER_DOT, puffleLetterDots } from "../src/lib/puffle-loader-letters.ts";
import { PUFFLE_LOADER_GRID_SCALE, PUFFLE_LOADER_STRETCH, puffleSceneFromSvg, puffleStillSvg, retimeAnimations, valueAt } from "../src/lib/puffle-loader-svg.ts";

const here = new URL(".", import.meta.url);
const out = new URL("../public/puffle-loader/", here);
const source = await readFile(new URL("puffle-loader.svg", here), "utf8");

// Tuned for icon size: a bolder outline on puffle only, solid eyes, no sheen, flat leds.
const OUTLINE_FADE = '<animate attributeName="opacity" begin="0s" dur="9s" repeatCount="indefinite" calcMode="spline" keyTimes="0;0.1556;0.2111;0.7722;0.8189;1" keySplines="0.45 0 0.55 1;0.45 0 0.55 1;0.45 0 0.55 1;0.45 0 0.55 1;0.45 0 0.55 1" values="1;1;0;0;1;1"/>';
// Puffle shrinks through the square into a dot the grid spreads out of, and back.
const IO = [0.45, 0, 0.55, 1], OUT = [0.2, 0.9, 0.3, 1], LINEAR = [0, 0, 1, 1];
const track = (template, entries) => ({
  template,
  keys: entries.map(([at, numbers]) => ({ at, numbers })),
  splines: entries.slice(1).map(([, , ease]) => ease ?? IO),
});
const fold = (attributes, original) => {
  const first = original.keys[0].numbers;
  if (attributes.attributeName === "d" && first.length > 200) {
    const square = valueAt(original, 2).map(value => 250 + (value - 250) * PUFFLE_LOADER_GRID_SCALE);
    const small = square.map(value => 250 + (value - 250) * PUFFLE_LOADER_DOT / 250);
    return track(original.template, [[0, first], [1.4, first], [2, square], [2.2, small], [6.62, small], [6.85, square, OUT], [7.4, first, OUT], [9, first]]);
  }
  // The body and grid fades, not the outline's, which starts earlier.
  if (attributes.attributeName === "opacity" && original.keys.length === 6 && Math.abs(original.keys[1].at - 2) < 0.01) {
    const [shown, hidden] = first[0] === 1 ? [[1], [0]] : [[0], [1]];
    return track(original.template, [[0, shown], [2.2, shown], [2.25, hidden, LINEAR], [6.6, hidden], [6.65, shown, LINEAR], [9, shown]]);
  }
  return original;
};
// Everything after the artwork's loop waits for the longer, word-spelling loop.
const stretch = ({ keys, ...rest }) => ({ ...rest, keys: keys.map(key => key.at > 6.42 ? { ...key, at: key.at + PUFFLE_LOADER_STRETCH } : key) });
let bands = 0;
const tuned = source
  .replace(/<style>[\s\S]*?<\/style>\n?/, "")
  .replace(/<g transform="rotate\(-\d+ 250 250\)" opacity="[\d.]+"><g class="wave-[ab]"><rect [^>]*\/><\/g><\/g>\n?/g, () => (bands++, ""))
  .replace(/<linearGradient id="band-[ab]"[\s\S]*?<\/linearGradient>\n?/g, "")
  .replaceAll('fill="url(#led-off)"', 'fill="#040506"')
  .replaceAll('<g mask="url(#leds)">', '<g opacity="0.403">')
  .replace(/<pattern id="led-(?:on|off)"[\s\S]*?<\/pattern>\n?/g, "")
  .replace(/<mask id="leds"[\s\S]*?<\/mask>\n?/, "")
  .replace(/<use href="#dot-\d+" fill="none" stroke="#9a9fa7" stroke-width="2.5"\/>\n?/g, "")
  .replace(/(<path d="[^"]+" fill="none") stroke="#9a9fa7" stroke-width="2.5" stroke-linejoin="round">/, `$1 stroke="#c3c8cf" stroke-width="14" stroke-linejoin="round">${OUTLINE_FADE}`)
  .replace('<stop stop-color="#7d8189"/><stop offset="1" stop-color="#eceef1"/>', '<stop stop-color="#e3e6ea"/><stop offset="1" stop-color="#e3e6ea"/>');
const svg = retimeAnimations(tuned, (attributes, original) => stretch(fold(attributes, original)));
if (bands !== 4 || svg.includes("url(#band") || svg.includes('stroke="#9a9fa7"') || svg.includes("url(#led")) throw new Error("scripts/puffle-loader.svg no longer has the shape this script tunes");

await mkdir(out, { recursive: true });
const built = { "scene.json": JSON.stringify({ ...puffleSceneFromSvg(svg), dots: puffleLetterDots() }), "still.svg": puffleStillSvg(svg) };
for (const [name, text] of Object.entries(built)) {
  await writeFile(new URL(name, out), text);
  console.log(`${name}: ${Math.round(text.length / 1024)} KB`);
}
// Versions the URLs so a rebuild never comes from cache.
const version = createHash("sha256").update(Object.values(built).join("")).digest("hex").slice(0, 12);
await writeFile(new URL("../src/lib/puffle-loader-version.ts", here), `// Written by scripts/build-puffle-loader.mjs.
export const PUFFLE_LOADER_VERSION = "${version}";
`);
console.log(`version ${version}`);
