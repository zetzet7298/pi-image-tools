import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const EXTENSION_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TEST_DIST_DIR = join(EXTENSION_ROOT, ".test-vision-dist");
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
        exclude: ["../node_modules", "../.test-vision-dist", "../test"],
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

const { loadVisionConfig, DEFAULT_VISION_CONFIG } = await import(
  pathToFileURL(join(TEST_DIST_DIR, "src", "vision-config.js")).href
);

function writeConfig(obj) {
  const dir = mkdtempSync(join(tmpdir(), "pi-vision-"));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(obj));
  return { dir, path };
}

test("vision is disabled by default with sane fallbacks", () => {
  const c = loadVisionConfig("/nonexistent/config.json", {});
  assert.equal(c.enabled, false);
  assert.equal(c.provider, "local-proxy");
  assert.equal(c.model, "gemini-3.5-flash-low");
  assert.equal(c.mode, "augment");
  assert.equal(c.maxImages, 4);
});

test("config.json vision block overrides defaults", () => {
  const { dir, path } = writeConfig({
    vision: { enabled: true, provider: "local-proxy", model: "qwen2.5-vl-7b", mode: "replace", maxImages: 2 },
  });
  const c = loadVisionConfig(path, {});
  assert.equal(c.enabled, true);
  assert.equal(c.model, "qwen2.5-vl-7b");
  assert.equal(c.mode, "replace");
  assert.equal(c.maxImages, 2);
  rmSync(dir, { recursive: true, force: true });
});

test("env overrides take precedence over config.json", () => {
  const { dir, path } = writeConfig({ vision: { enabled: false, model: "gemini-3.5-flash-low" } });
  const c = loadVisionConfig(path, {
    PI_IMAGE_TOOLS_VISION: "1",
    PI_IMAGE_TOOLS_VISION_MODEL: "claude-haiku-4.5",
    PI_IMAGE_TOOLS_VISION_MODE: "replace",
    PI_IMAGE_TOOLS_VISION_MAX_IMAGES: "8",
  });
  assert.equal(c.enabled, true);
  assert.equal(c.model, "claude-haiku-4.5");
  assert.equal(c.mode, "replace");
  assert.equal(c.maxImages, 8);
  rmSync(dir, { recursive: true, force: true });
});

test("invalid mode and out-of-range values fall back safely", () => {
  const { dir, path } = writeConfig({ vision: { enabled: true, mode: "bogus", maxImages: 0 } });
  const c = loadVisionConfig(path, { PI_IMAGE_TOOLS_VISION_MODE: "alsobad" });
  assert.equal(c.mode, "augment"); // bogus + alsobad ignored
  assert.equal(c.maxImages, 4); // 0 rejected, default kept
  rmSync(dir, { recursive: true, force: true });
});

test("PI_IMAGE_TOOLS_VISION=off disables even if config enables", () => {
  const { dir, path } = writeConfig({ vision: { enabled: true } });
  const c = loadVisionConfig(path, { PI_IMAGE_TOOLS_VISION: "off" });
  assert.equal(c.enabled, false);
  rmSync(dir, { recursive: true, force: true });
});
