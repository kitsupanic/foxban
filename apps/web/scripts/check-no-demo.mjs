// Fails when the production build (`dist`) contains demo code (ADR 0132). Run after `pnpm build`;
// `--demo` checks the opposite on `dist-demo`, so the markers are known to be the demo's.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const MARKERS = ["This is a demo. Changes stay in this browser.", "Not available in the demo.", "foxban-demo-board", "sample-card-drag"];
const demo = process.argv.includes("--demo");
const dir = new URL(`../${demo ? "dist-demo" : "dist"}/assets/`, import.meta.url);
const code = readdirSync(dir).filter((name) => name.endsWith(".js")).map((name) => readFileSync(join(dir.pathname, name), "utf8")).join("\n");
const found = MARKERS.filter((marker) => code.includes(marker));
if (demo ? found.length !== MARKERS.length : found.length > 0) {
  console.error(demo ? `dist-demo lacks demo markers: ${MARKERS.filter((m) => !found.includes(m)).join(", ")}` : `dist contains demo code: ${found.join(", ")}`);
  process.exit(1);
}
console.log(demo ? "dist-demo contains the demo" : "dist contains no demo code");
