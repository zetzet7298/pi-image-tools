import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isRecord } from "./config.js";

/**
 * Vision-model routing config for pi-image-tools.
 *
 * When enabled, images returned by the built-in `read` tool are sent to a
 * dedicated vision model (e.g. a fast/cheap multimodal model) to produce a
 * text description. That description is injected into the tool result so the
 * MAIN model receives text instead of (or alongside) raw image bytes.
 *
 * Default is DISABLED, preserving current behavior (shrink-only). Configure via
 * a `vision` block in the extension's config.json, or override per-field with
 * environment variables.
 */

const EXTENSION_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_FILE_NAME = "config.json";

export type VisionMode = "augment" | "replace";

export interface VisionConfig {
  enabled: boolean;
  provider: string;
  model: string;
  mode: VisionMode;
  prompt: string;
  maxImages: number;
  thinkingLevel: string;
  maxTokens: number;
}

const DEFAULT_PROMPT =
  "Describe this image precisely and completely for a coding agent. " +
  "Include UI layout, visible text, controls, colors, dimensions, and any " +
  "notable structure. Be factual and concise; do not speculate.";

export const DEFAULT_VISION_CONFIG: VisionConfig = {
  enabled: false,
  provider: "local-proxy",
  model: "gemini-3.5-flash-low",
  mode: "augment",
  prompt: DEFAULT_PROMPT,
  maxImages: 4,
  thinkingLevel: "off",
  maxTokens: 1024,
};

function envOverride(env: NodeJS.ProcessEnv, base: VisionConfig): VisionConfig {
  const out = { ...base };
  const en = env.PI_IMAGE_TOOLS_VISION;
  if (en !== undefined) {
    const n = en.trim().toLowerCase();
    out.enabled = !(n === "0" || n === "false" || n === "off" || n === "no" || n === "");
  }
  if (env.PI_IMAGE_TOOLS_VISION_PROVIDER) out.provider = env.PI_IMAGE_TOOLS_VISION_PROVIDER.trim();
  if (env.PI_IMAGE_TOOLS_VISION_MODEL) out.model = env.PI_IMAGE_TOOLS_VISION_MODEL.trim();
  const mode = env.PI_IMAGE_TOOLS_VISION_MODE?.trim().toLowerCase();
  if (mode === "augment" || mode === "replace") out.mode = mode;
  if (env.PI_IMAGE_TOOLS_VISION_PROMPT) out.prompt = env.PI_IMAGE_TOOLS_VISION_PROMPT;
  const mi = Number(env.PI_IMAGE_TOOLS_VISION_MAX_IMAGES);
  if (Number.isFinite(mi) && mi >= 1) out.maxImages = Math.floor(mi);
  if (env.PI_IMAGE_TOOLS_VISION_THINKING) out.thinkingLevel = env.PI_IMAGE_TOOLS_VISION_THINKING.trim();
  const mt = Number(env.PI_IMAGE_TOOLS_VISION_MAX_TOKENS);
  if (Number.isFinite(mt) && mt >= 1) out.maxTokens = Math.floor(mt);
  return out;
}

function parseVisionBlock(raw: unknown, base: VisionConfig): VisionConfig {
  if (!isRecord(raw)) {
    return base;
  }
  const out = { ...base };
  if (typeof raw.enabled === "boolean") out.enabled = raw.enabled;
  if (typeof raw.provider === "string" && raw.provider.trim()) out.provider = raw.provider.trim();
  if (typeof raw.model === "string" && raw.model.trim()) out.model = raw.model.trim();
  if (raw.mode === "augment" || raw.mode === "replace") out.mode = raw.mode;
  if (typeof raw.prompt === "string" && raw.prompt.trim()) out.prompt = raw.prompt;
  if (typeof raw.maxImages === "number" && raw.maxImages >= 1) out.maxImages = Math.floor(raw.maxImages);
  if (typeof raw.thinkingLevel === "string" && raw.thinkingLevel.trim()) {
    out.thinkingLevel = raw.thinkingLevel.trim();
  }
  if (typeof raw.maxTokens === "number" && raw.maxTokens >= 1) out.maxTokens = Math.floor(raw.maxTokens);
  return out;
}

export function getVisionConfigPath(): string {
  return join(EXTENSION_ROOT, CONFIG_FILE_NAME);
}

/**
 * Load vision config: defaults <- config.json `vision` block <- env overrides.
 * Never throws; on malformed JSON it falls back to defaults + env.
 */
export function loadVisionConfig(
  path = getVisionConfigPath(),
  environment: NodeJS.ProcessEnv = process.env,
): VisionConfig {
  let base = DEFAULT_VISION_CONFIG;
  if (existsSync(path)) {
    try {
      const raw = JSON.parse(readFileSync(path, "utf-8")) as unknown;
      if (isRecord(raw)) {
        base = parseVisionBlock(raw.vision, DEFAULT_VISION_CONFIG);
      }
    } catch {
      base = DEFAULT_VISION_CONFIG;
    }
  }
  return envOverride(environment, base);
}
