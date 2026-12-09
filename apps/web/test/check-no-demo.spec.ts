import { expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/check-no-demo.mjs", import.meta.url));

// The check reads the build next to it, so it runs from a copy in a folder whose name has a space.
function runCheck(assets: string): { status: number | null; output: string } {
  const root = mkdtempSync(join(tmpdir(), "foxban check "));
  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "dist", "assets"), { recursive: true });
    copyFileSync(script, join(root, "scripts", "check-no-demo.mjs"));
    writeFileSync(join(root, "dist", "assets", "index.js"), assets);
    const run = spawnSync(process.execPath, [join(root, "scripts", "check-no-demo.mjs")], { encoding: "utf8" });
    return { status: run.status, output: run.stdout + run.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("the no-demo check passes a clean build in a path with a space", () => {
  const run = runCheck("console.log('board');");
  expect(run.output).toContain("dist contains no demo code");
  expect(run.status).toBe(0);
});

test("the no-demo check fails a build that contains demo code", () => {
  const run = runCheck("const k = 'foxban-demo-board';");
  expect(run.output).toContain("dist contains demo code: foxban-demo-board");
  expect(run.status).toBe(1);
});
