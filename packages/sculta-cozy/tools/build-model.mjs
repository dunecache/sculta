/**
 * Build one cozy model to a colored GLB.
 *
 *   node tools/build-model.mjs models/cappy.cozy build/cappy.glb [--params '{"head_size":1.05}']
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCozy } from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));

const [input, output, flag, paramsJson] = process.argv.slice(2);
if (!input || !output) {
  console.error("usage: node tools/build-model.mjs <model.cozy> <out.glb> [--params '{...}']");
  process.exit(1);
}

const source = await readFile(resolve(input), "utf8");
const params = flag === "--params" ? JSON.parse(paramsJson ?? "{}") : {};
const result = await buildCozy(source, { params });

await mkdir(dirname(resolve(output)), { recursive: true });
await writeFile(resolve(output), result.glb);

console.log(
  `wrote ${output} — ${result.stats.parts} parts, ${result.stats.tris} triangles, ` +
    `${result.stats.anchors} anchors, ${result.stats.passes} passes, ${result.stats.ms} ms`,
);
for (const warning of result.warnings) console.log(`  warning: ${warning}`);
void here;
