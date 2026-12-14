import { cp, mkdir } from "node:fs/promises";
import { eveServerFunctions } from "./eve-server-functions.mjs";

const root = new URL("../", import.meta.url);
const source = new URL("node_modules/", root);
const packages = [
  "@tesseract.js-data/eng", "tesseract.js", "tesseract.js-core",
  "bmp-js", "idb-keyval", "is-url", "node-fetch", "regenerator-runtime",
  "wasm-feature-detect", "zlibjs", "whatwg-url", "tr46", "webidl-conversions"
];

for (const server of await eveServerFunctions(root)) {
  for (const name of packages) {
    const destination = new URL(`node_modules/${name}/`, server);
    await mkdir(destination, { recursive: true });
    await cp(new URL(`${name}/`, source), destination, { recursive: true });
  }
}
