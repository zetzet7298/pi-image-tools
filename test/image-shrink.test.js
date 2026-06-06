import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXTENSION_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TEST_DIST_DIR = join(EXTENSION_ROOT, ".test-shrink-dist");
const TSCONFIG_PATH = join(TEST_DIST_DIR, "tsconfig.test.json");
const NPX_COMMAND = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "npx";

function compileTestModules() {
  rmSync(TEST_DIST_DIR, { recursive: true, force: true });
  mkdirSync(TEST_DIST_DIR, { recursive: true });
  writeFileSync(
    TSCONFIG_PATH,
    `${JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          noEmit: false,
          noCheck: true,
          outDir: TEST_DIST_DIR,
          rootDir: EXTENSION_ROOT,
          skipLibCheck: true,
          resolveJsonModule: true,
        },
        include: ["../index.ts", "../src/**/*.ts"],
        exclude: ["../node_modules", "../.test-shrink-dist", "../test"],
      },
      null,
      2,
    )}\n`,
    "utf-8",
  );

  const commandArgs =
    process.platform === "win32"
      ? ["/d", "/s", "/c", `npx --yes -p typescript@5.7.3 tsc -p ${TSCONFIG_PATH}`]
      : ["--yes", "-p", "typescript@5.7.3", "tsc", "-p", TSCONFIG_PATH];

  execFileSync(NPX_COMMAND, commandArgs, { cwd: EXTENSION_ROOT, stdio: "pipe" });
}

compileTestModules();

const { loadShrinkSettings, shouldConsiderPath, buildShrinkArgs, shrinkImageFile } = await import(
  pathToFileURL(join(TEST_DIST_DIR, "src", "image-shrink.js")).href
);

const DEFAULT_SETTINGS = { enabled: true, maxEdge: 1024, minBytes: 200 * 1024, quality: 82 };

test("loadShrinkSettings defaults are sane and opt-out via env", () => {
  const defaults = loadShrinkSettings({});
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.maxEdge, 1024);
  assert.equal(defaults.minBytes, 200 * 1024);
  assert.equal(defaults.quality, 82);

  assert.equal(loadShrinkSettings({ PI_IMAGE_TOOLS_AUTO_SHRINK: "false" }).enabled, false);
  assert.equal(loadShrinkSettings({ PI_IMAGE_TOOLS_AUTO_SHRINK: "0" }).enabled, false);
  assert.equal(loadShrinkSettings({ PI_IMAGE_TOOLS_SHRINK_MAX_EDGE: "2048" }).maxEdge, 2048);
  assert.equal(loadShrinkSettings({ PI_IMAGE_TOOLS_SHRINK_MIN_BYTES: "5000" }).minBytes, 5000);
  // invalid values fall back to defaults
  assert.equal(loadShrinkSettings({ PI_IMAGE_TOOLS_SHRINK_MAX_EDGE: "abc" }).maxEdge, 1024);
});

test("shouldConsiderPath gates on enabled, extension, and byte size", () => {
  assert.equal(shouldConsiderPath("/x/a.png", 300_000, DEFAULT_SETTINGS), true);
  assert.equal(shouldConsiderPath("/x/a.PNG", 300_000, DEFAULT_SETTINGS), true);
  assert.equal(shouldConsiderPath("/x/a.jpg", 300_000, DEFAULT_SETTINGS), true);
  // too small on disk
  assert.equal(shouldConsiderPath("/x/a.png", 1000, DEFAULT_SETTINGS), false);
  // non-image extension
  assert.equal(shouldConsiderPath("/x/a.txt", 999_999, DEFAULT_SETTINGS), false);
  // gif is not in the shrink set (animation safety)
  assert.equal(shouldConsiderPath("/x/a.gif", 999_999, DEFAULT_SETTINGS), false);
  // disabled
  assert.equal(shouldConsiderPath("/x/a.png", 999_999, { ...DEFAULT_SETTINGS, enabled: false }), false);
});

test("buildShrinkArgs uses a shrink-only geometry and adds quality only for lossy formats", () => {
  const png = buildShrinkArgs("/x/a.png", "/x/a.png.tmp", DEFAULT_SETTINGS);
  assert.deepEqual(png, ["/x/a.png", "-resize", "1024x1024>", "/x/a.png.tmp"]);

  const jpg = buildShrinkArgs("/x/a.jpg", "/x/a.jpg.tmp", DEFAULT_SETTINGS);
  assert.deepEqual(jpg, ["/x/a.jpg", "-resize", "1024x1024>", "-quality", "82", "/x/a.jpg.tmp"]);

  const webp = buildShrinkArgs("/x/a.webp", "/x/a.webp.tmp", { ...DEFAULT_SETTINGS, quality: 90 });
  assert.deepEqual(webp, ["/x/a.webp", "-resize", "1024x1024>", "-quality", "90", "/x/a.webp.tmp"]);
});

test("shrinkImageFile skips files below the byte threshold without spawning", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-shrink-"));
  const file = join(dir, "tiny.png");
  writeFileSync(file, Buffer.alloc(1000, 1));
  let called = false;
  const runner = () => {
    called = true;
    return { status: 0, stderr: Buffer.alloc(0) };
  };
  const result = shrinkImageFile(file, DEFAULT_SETTINGS, { runner });
  assert.equal(result.status, "skipped");
  assert.equal(called, false);
  rmSync(dir, { recursive: true, force: true });
});

test("shrinkImageFile reports unavailable when no ImageMagick binary exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-shrink-"));
  const file = join(dir, "big.png");
  writeFileSync(file, Buffer.alloc(300 * 1024, 7));
  const runner = (command) => {
    const error = Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" });
    return { status: null, error, stderr: Buffer.alloc(0) };
  };
  const result = shrinkImageFile(file, DEFAULT_SETTINGS, { runner, platform: "linux" });
  assert.equal(result.status, "unavailable");
  rmSync(dir, { recursive: true, force: true });
});

test("shrinkImageFile adopts a smaller resized file atomically", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-shrink-"));
  const file = join(dir, "shot.png");
  writeFileSync(file, Buffer.alloc(300 * 1024, 9));
  // mock runner writes a small temp output file (simulating ImageMagick)
  const runner = (_command, args) => {
    const tmpPath = args[args.length - 1];
    writeFileSync(tmpPath, Buffer.alloc(4 * 1024, 0));
    return { status: 0, stderr: Buffer.alloc(0) };
  };
  const before = statSync(file).size;
  const result = shrinkImageFile(file, DEFAULT_SETTINGS, { runner, platform: "linux" });
  assert.equal(result.status, "shrunk");
  assert.equal(result.beforeBytes, before);
  assert.ok(result.afterBytes < before);
  assert.equal(statSync(file).size, 4 * 1024, "source replaced by smaller file");
  rmSync(dir, { recursive: true, force: true });
});

test("shrinkImageFile keeps the original when the resized output is not smaller", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-shrink-"));
  const file = join(dir, "shot.png");
  writeFileSync(file, Buffer.alloc(300 * 1024, 9));
  const runner = (_command, args) => {
    const tmpPath = args[args.length - 1];
    writeFileSync(tmpPath, Buffer.alloc(400 * 1024, 0)); // bigger
    return { status: 0, stderr: Buffer.alloc(0) };
  };
  const result = shrinkImageFile(file, DEFAULT_SETTINGS, { runner, platform: "linux" });
  assert.equal(result.status, "skipped");
  assert.equal(statSync(file).size, 300 * 1024, "original preserved");
  rmSync(dir, { recursive: true, force: true });
});
