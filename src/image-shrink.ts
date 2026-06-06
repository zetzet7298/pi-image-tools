import { spawnSync } from "node:child_process";
import { existsSync, renameSync, statSync, unlinkSync } from "node:fs";
import { extname } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isToolCallEventType } from "@earendil-works/pi-coding-agent";

import type { DebugLogger } from "./debug-logger.js";
import { extensionToMimeType } from "./image-mime.js";

/**
 * Auto-shrink large image files in place before pi's `read` tool ingests them
 * as base64 attachments. Full-screen screenshots (e.g. 1920x1080 PNG) can blow
 * up the model context window; downscaling at read time keeps vision working
 * while bounding token cost.
 *
 * Hook point: `tool_call` on the built-in `read` tool fires before execution,
 * so we can resize the on-disk file and let `read` pick up the smaller bytes.
 *
 * Resizing uses the same ImageMagick binaries the transcode path already
 * depends on (`magick`, falling back to `convert` on unix). No new runtime
 * dependency is added. If ImageMagick is missing, the read proceeds untouched.
 */

const ENABLE_ENV_VAR = "PI_IMAGE_TOOLS_AUTO_SHRINK";
const MAX_EDGE_ENV_VAR = "PI_IMAGE_TOOLS_SHRINK_MAX_EDGE";
const MIN_BYTES_ENV_VAR = "PI_IMAGE_TOOLS_SHRINK_MIN_BYTES";
const QUALITY_ENV_VAR = "PI_IMAGE_TOOLS_SHRINK_QUALITY";

const DEFAULT_MAX_EDGE = 1024;
const DEFAULT_MIN_BYTES = 200 * 1024;
const DEFAULT_QUALITY = 82;

const SHRINK_TIMEOUT_MS = 30_000;
const SHRINK_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

const SHRINKABLE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

export interface ShrinkSettings {
  enabled: boolean;
  maxEdge: number;
  minBytes: number;
  quality: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return fallback;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return Math.floor(parsed);
}

function parseEnabled(raw: string | undefined): boolean {
  if (raw === undefined) {
    return true; // opt-out, on by default
  }
  const normalized = raw.trim().toLowerCase();
  return !(normalized === "0" || normalized === "false" || normalized === "off" || normalized === "no");
}

export function loadShrinkSettings(environment: NodeJS.ProcessEnv = process.env): ShrinkSettings {
  const quality = Math.min(100, parsePositiveInt(environment[QUALITY_ENV_VAR], DEFAULT_QUALITY));
  return {
    enabled: parseEnabled(environment[ENABLE_ENV_VAR]),
    maxEdge: parsePositiveInt(environment[MAX_EDGE_ENV_VAR], DEFAULT_MAX_EDGE),
    minBytes: parsePositiveInt(environment[MIN_BYTES_ENV_VAR], DEFAULT_MIN_BYTES),
    quality,
  };
}

const DEFAULT_TOOLS_WIN = ["magick"] as const;
const DEFAULT_TOOLS_UNIX = ["magick", "convert"] as const;

function defaultTools(platform: NodeJS.Platform): readonly string[] {
  return platform === "win32" ? DEFAULT_TOOLS_WIN : DEFAULT_TOOLS_UNIX;
}

export interface ShrinkRunner {
  (command: string, args: readonly string[]): {
    status: number | null;
    error?: NodeJS.ErrnoException;
    stderr: Buffer;
  };
}

const defaultRunner: ShrinkRunner = (command, args) => {
  const result = spawnSync(command, args as string[], {
    maxBuffer: SHRINK_MAX_BUFFER_BYTES,
    timeout: SHRINK_TIMEOUT_MS,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
  });
  return {
    status: result.status,
    error: result.error as NodeJS.ErrnoException | undefined,
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr : Buffer.from(""),
  };
};

/**
 * Decide whether a read target is a candidate for shrinking, based purely on
 * extension and on-disk byte size. Pure function for easy testing.
 */
export function shouldConsiderPath(path: string, sizeBytes: number, settings: ShrinkSettings): boolean {
  if (!settings.enabled) {
    return false;
  }
  const ext = extname(path).toLowerCase();
  if (!SHRINKABLE_EXTENSIONS.has(ext)) {
    return false;
  }
  return sizeBytes >= settings.minBytes;
}

/**
 * Build ImageMagick args that downscale in place only when the image exceeds
 * maxEdge on its longest side (the trailing `>` flag), preserving aspect ratio.
 * Output goes to a temp file so a failed conversion never corrupts the source.
 */
export function buildShrinkArgs(
  srcPath: string,
  tmpPath: string,
  settings: ShrinkSettings,
): string[] {
  const ext = extname(srcPath).toLowerCase();
  const geometry = `${settings.maxEdge}x${settings.maxEdge}>`;
  const args = [srcPath, "-resize", geometry];
  if (ext === ".jpg" || ext === ".jpeg" || ext === ".webp") {
    args.push("-quality", String(settings.quality));
  }
  args.push(tmpPath);
  return args;
}

export interface ShrinkResult {
  status: "shrunk" | "skipped" | "unavailable" | "error";
  beforeBytes?: number;
  afterBytes?: number;
  detail?: string;
}

/**
 * Resize a single image file in place if it is over the configured limits.
 * Writes to a sibling temp file then atomically renames over the source, so a
 * crash or ImageMagick failure leaves the original intact.
 */
export function shrinkImageFile(
  path: string,
  settings: ShrinkSettings,
  options: { runner?: ShrinkRunner; platform?: NodeJS.Platform } = {},
): ShrinkResult {
  let beforeBytes: number;
  try {
    beforeBytes = statSync(path).size;
  } catch {
    return { status: "skipped", detail: "stat failed" };
  }

  if (!shouldConsiderPath(path, beforeBytes, settings)) {
    return { status: "skipped", beforeBytes };
  }

  const runner = options.runner ?? defaultRunner;
  const tools = defaultTools(options.platform ?? process.platform);
  const tmpPath = `${path}.pi-shrink-${process.pid}-${Date.now()}.tmp`;

  const failures: string[] = [];
  for (const tool of tools) {
    const args = buildShrinkArgs(path, tmpPath, settings);
    const result = runner(tool, args);
    if (result.error) {
      failures.push(`${tool}: ${result.error.message}`);
      if (result.error.code === "ENOENT") {
        continue; // try next tool
      }
      break;
    }
    if (result.status !== 0 || !existsSync(tmpPath)) {
      const stderr = result.stderr.toString("utf8").trim();
      failures.push(`${tool} exited ${result.status}${stderr ? `: ${stderr}` : ""}`);
      break;
    }
    let afterBytes: number;
    try {
      afterBytes = statSync(tmpPath).size;
    } catch {
      safeUnlink(tmpPath);
      return { status: "error", beforeBytes, detail: "temp stat failed" };
    }
    // Only adopt the resized file when it is actually smaller; some already
    // small-but-large-dimension edge cases can round-trip larger.
    if (afterBytes > 0 && afterBytes < beforeBytes) {
      try {
        renameSync(tmpPath, path);
        return { status: "shrunk", beforeBytes, afterBytes };
      } catch (error) {
        safeUnlink(tmpPath);
        return { status: "error", beforeBytes, detail: `rename failed: ${String(error)}` };
      }
    }
    safeUnlink(tmpPath);
    return { status: "skipped", beforeBytes, afterBytes };
  }

  safeUnlink(tmpPath);
  return {
    status: "unavailable",
    beforeBytes,
    detail: failures.length > 0 ? failures.join("; ") : "no ImageMagick binary",
  };
}

function safeUnlink(path: string): void {
  try {
    if (existsSync(path)) {
      unlinkSync(path);
    }
  } catch {
    // best effort cleanup
  }
}

const isUnavailableNotified = new WeakSet<ExtensionAPI>();

/**
 * Register the `tool_call` hook that shrinks oversized images before pi's
 * built-in `read` tool loads them. Resolves `~` only minimally — pi passes an
 * already-resolved absolute path in most flows, but we also expand a leading
 * tilde defensively.
 */
export function registerImageShrink(
  pi: ExtensionAPI,
  options: { logger?: DebugLogger; environment?: NodeJS.ProcessEnv } = {},
): void {
  const logger = options.logger;
  const settings = loadShrinkSettings(options.environment);

  logger?.log("shrink.register", {
    enabled: settings.enabled,
    maxEdge: settings.maxEdge,
    minBytes: settings.minBytes,
  });

  if (!settings.enabled) {
    return;
  }

  pi.on("tool_call", async (event, ctx) => {
    if (!isToolCallEventType("read", event)) {
      return;
    }

    const rawPath = event.input?.path;
    if (typeof rawPath !== "string" || rawPath.length === 0) {
      return;
    }

    const path = expandTilde(rawPath);
    const ext = extname(path).toLowerCase();
    if (!SHRINKABLE_EXTENSIONS.has(ext) && extensionToMimeType(ext) === null) {
      return;
    }

    let result: ShrinkResult;
    try {
      result = shrinkImageFile(path, settings);
    } catch (error) {
      logger?.log("shrink.error", { path, error: String(error) });
      return;
    }

    logger?.log("shrink.result", { path, ...result });

    if (result.status === "shrunk" && result.beforeBytes && result.afterBytes) {
      const before = formatBytes(result.beforeBytes);
      const after = formatBytes(result.afterBytes);
      if (ctx.hasUI) {
        ctx.ui.notify(`Auto-shrunk image before read: ${before} → ${after}`, "info");
      }
    } else if (result.status === "unavailable" && !isUnavailableNotified.has(pi)) {
      isUnavailableNotified.add(pi);
      if (ctx.hasUI) {
        ctx.ui.notify(
          "pi-image-tools: install ImageMagick (magick/convert) to auto-shrink large images before read.",
          "warning",
        );
      }
    }
  });
}

function expandTilde(path: string): string {
  if (path === "~" || path.startsWith("~/")) {
    const home = process.env.HOME || process.env.USERPROFILE || "";
    if (home) {
      return path === "~" ? home : `${home}${path.slice(1)}`;
    }
  }
  return path;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ["KB", "MB", "GB"] as const;
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unitIndex]}`;
}
