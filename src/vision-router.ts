import { complete } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isReadToolResult, type ModelRegistry } from "@earendil-works/pi-coding-agent";

import type { DebugLogger } from "./debug-logger.js";
import { loadVisionConfig, type VisionConfig } from "./vision-config.js";

/**
 * Route images from the built-in `read` tool through a dedicated vision model
 * and inject a text description into the tool result. Keeps the MAIN model's
 * context cheap (text instead of image bytes) while still surfacing what the
 * image contains.
 *
 * Hook point: `tool_result` on `read` fires after the tool produces its
 * content (TextContent | ImageContent)[] and lets us return a modified
 * content array.
 */

type ImageBlock = { type: "image"; data: string; mimeType: string };
type TextBlock = { type: "text"; text: string };
type ContentBlock = TextBlock | ImageBlock;

function isImageBlock(b: ContentBlock): b is ImageBlock {
  return b.type === "image" && typeof (b as ImageBlock).data === "string";
}

/**
 * Ask the configured vision model to describe a single image. Returns the
 * description text, or null if the call fails / model is unavailable.
 */
async function describeImage(
  registry: ModelRegistry,
  image: ImageBlock,
  config: VisionConfig,
  signal: AbortSignal | undefined,
  logger: DebugLogger | undefined,
): Promise<string | null> {
  const model = registry.find(config.provider, config.model);
  if (!model) {
    logger?.log("vision.model_not_found", { provider: config.provider, model: config.model });
    return null;
  }

  logger?.log("vision.describe_start", { mimeType: image.mimeType });

  // Resolve provider auth (apiKey + headers) from models.json the same way the
  // session does, then pass it explicitly to complete(). Without this, complete
  // reports "No API key for provider" for custom providers.
  let auth: { apiKey?: string; headers?: Record<string, string> } = {};
  try {
    const resolved = await registry.getApiKeyAndHeaders(model);
    if (resolved.ok) {
      auth = { apiKey: resolved.apiKey, headers: resolved.headers };
    } else {
      logger?.log("vision.auth_failed", { error: (resolved as { ok: false; error: string }).error });
    }
  } catch (error) {
    logger?.log("vision.auth_error", { error: String(error) });
  }

  try {
    const result = await complete(
      model,
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: config.prompt },
              { type: "image", data: image.data, mimeType: image.mimeType },
            ],
            timestamp: Date.now(),
          },
        ],
      },
      { maxTokens: config.maxTokens, signal, apiKey: auth.apiKey, headers: auth.headers },
    );

    const text = result.content
      .filter((c): c is TextBlock => c.type === "text")
      .map((c) => c.text)
      .join("")
      .trim();

    logger?.log("vision.describe_done", { textLen: text.length, stopReason: result.stopReason });
    return text.length > 0 ? text : null;
  } catch (error) {
    logger?.log("vision.describe_failed", { error: String(error) });
    return null;
  }
}

const unavailableNotified = new WeakSet<ExtensionAPI>();

/**
 * Register the `tool_result` hook that runs read-tool images through the
 * configured vision model. No-op when disabled (default), so the extension's
 * baseline behavior (shrink-only) is unchanged unless the user opts in.
 */
export function registerVisionRouter(
  pi: ExtensionAPI,
  options: { logger?: DebugLogger; environment?: NodeJS.ProcessEnv } = {},
): void {
  const logger = options.logger;
  const config = loadVisionConfig(undefined, options.environment);

  logger?.log("vision.register", {
    enabled: config.enabled,
    provider: config.provider,
    model: config.model,
    mode: config.mode,
  });

  if (!config.enabled) {
    return;
  }

  pi.on("tool_result", async (event, ctx) => {
    if (!isReadToolResult(event)) {
      return;
    }

    const content = event.content as ContentBlock[];
    const images = content.filter(isImageBlock);
    if (images.length === 0) {
      return;
    }

    const limited = images.slice(0, config.maxImages);
    const descriptions: string[] = [];
    for (const image of limited) {
      const desc = await describeImage(ctx.modelRegistry, image, config, ctx.signal, logger);
      if (desc) {
        descriptions.push(desc);
      }
    }

    if (descriptions.length === 0) {
      if (!unavailableNotified.has(pi)) {
        unavailableNotified.add(pi);
        if (ctx.hasUI) {
          ctx.ui.notify(
            `pi-image-tools: vision model ${config.provider}/${config.model} returned no description; passing image through.`,
            "warning",
          );
        }
      }
      return;
    }

    const descBlocks: TextBlock[] = descriptions.map((d, i) => ({
      type: "text",
      text: `[Vision description (${config.provider}/${config.model})${
        limited.length > 1 ? ` #${i + 1}` : ""
      }]\n${d}`,
    }));

    let newContent: ContentBlock[];
    if (config.mode === "replace") {
      // Drop image bytes, keep any original text + add descriptions.
      const nonImages = content.filter((b): b is TextBlock => b.type === "text");
      newContent = [...nonImages, ...descBlocks];
    } else {
      // augment: keep everything, append descriptions.
      newContent = [...content, ...descBlocks];
    }

    if (ctx.hasUI) {
      ctx.ui.notify(
        `Vision: described ${descriptions.length} image(s) via ${config.model} (${config.mode})`,
        "info",
      );
    }
    logger?.log("vision.result", {
      images: limited.length,
      described: descriptions.length,
      mode: config.mode,
    });

    return { content: newContent };
  });
}
