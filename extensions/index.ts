/**
 * Auto-generates a session title from the first prompt and stores it with
 * pi.setSessionName(), so sessions show a short name in `/resume`.
 *
 * Fork of https://github.com/djdembeck/pi-session-title (MIT).
 *
 * Differences from upstream 1.1.0:
 * - Generates the title through ctx.modelRegistry.complete(), which resolves
 *   authentication, dynamic headers, and OpenCode's required x-opencode-session
 *   header. Upstream called pi-ai compat complete() without a session id, which
 *   fails with HTTP 400 MissingSessionID on opencode-go and yields no title.
 * - Default max output tokens raised from 30 to 400: reasoning models spend the
 *   first output tokens on reasoning and return no text at a 30-token budget.
 * - Empty or failed attempts retry once on the next prompt before giving up.
 * - Interactive sessions (ctx.hasUI) generate in the background so the first
 *   prompt is not blocked; print/JSON modes await the title before exit.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";

const DEFAULT_TITLE_PROMPT = `Generate a concise title (max 6 words) for this coding session based on the first user message.

First message: {{firstMessage}}
Working directory: {{cwd}}

Respond with ONLY the title, no quotes or punctuation.`;

const DEFAULT_MAX_INPUT = 2000;
const DEFAULT_MAX_TOKENS = 400;
const MAX_ATTEMPTS = 2;
const MAX_TITLE_LENGTH = 72;

interface TitleConfig {
  templatePath?: string;
  maxInputLength: number;
  maxOutputTokens: number;
  enabled: boolean;
}

interface TemplateContext {
  firstMessage: string;
  cwd: string;
  timestamp: string;
  [key: string]: string;
}

const PROJECT_TEMPLATE_PATHS = [
  ".pi/prompts/title.md",
  ".omp/prompts/title.md",
];

const GLOBAL_TEMPLATE_PATHS = [
  (home: string) => path.join(home, ".pi", "agent", "prompts", "title.md"),
  (home: string) => path.join(home, ".omp", "agent", "prompts", "title.md"),
];

function validatePositiveInteger(value: unknown, defaultValue: number): number {
  const num = Number(value);
  return Number.isFinite(num) && Number.isInteger(num) && num > 0 ? num : defaultValue;
}

function loadConfig(): TitleConfig {
  return {
    templatePath: process.env.PI_TITLE_TEMPLATE,
    maxInputLength: validatePositiveInteger(
      process.env.PI_TITLE_MAX_INPUT ? parseInt(process.env.PI_TITLE_MAX_INPUT, 10) : DEFAULT_MAX_INPUT,
      DEFAULT_MAX_INPUT,
    ),
    maxOutputTokens: validatePositiveInteger(
      process.env.PI_TITLE_MAX_TOKENS ? parseInt(process.env.PI_TITLE_MAX_TOKENS, 10) : DEFAULT_MAX_TOKENS,
      DEFAULT_MAX_TOKENS,
    ),
    enabled: process.env.PI_TITLE_ENABLED !== "false",
  };
}

function renderTemplate(template: string, context: TemplateContext): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    if (key in context) {
      return context[key];
    }
    return match;
  });
}

function sanitizeTitle(title: string): string {
  return title
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/\s+/g, " ")
    .slice(0, MAX_TITLE_LENGTH);
}

function formatTerminalTitle(sessionName: string, cwd: string): string {
  const cwdBasename = path.basename(cwd);
  return cwdBasename ? `${sessionName} - ${cwdBasename}` : sessionName;
}

function applyTerminalTitle(ctx: ExtensionContext, sessionName: string | undefined): void {
  if (!sessionName) {
    return;
  }
  const setTitle = ctx.ui?.setTitle;
  if (typeof setTitle !== "function") {
    return;
  }
  setTitle(formatTerminalTitle(sessionName, ctx.cwd));
}

function isPromptTitleCandidate(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  return !trimmed.startsWith("/") && !trimmed.startsWith("!") && !trimmed.startsWith("$");
}

async function resolveTemplatePath(cwd: string, customPath?: string): Promise<string | null> {
  const existsAsync = async (candidatePath: string): Promise<boolean> =>
    await fs.promises.access(candidatePath).then(() => true).catch(() => false);

  if (customPath) {
    const absolutePath = path.isAbsolute(customPath)
      ? customPath
      : path.join(cwd, customPath);

    if (await existsAsync(absolutePath)) {
      return absolutePath;
    }
    return null;
  }

  for (const relativePath of PROJECT_TEMPLATE_PATHS) {
    const fullPath = path.join(cwd, relativePath);
    if (await existsAsync(fullPath)) {
      return fullPath;
    }
  }

  const home = process.env.HOME || process.env.USERPROFILE;
  if (home) {
    for (const getPath of GLOBAL_TEMPLATE_PATHS) {
      const fullPath = getPath(home);
      if (await existsAsync(fullPath)) {
        return fullPath;
      }
    }
  }

  return null;
}

/**
 * Extract a plausible title from thinking/reasoning content by filtering
 * out common reasoning patterns and returning the first substantive line.
 */
function extractTitleFromThinking(thinking: string): string | null {
  const metaPrefixes = [
    "we are", "according to", "let me", "i need to",
    "the user wants", "the user asked", "the user is",
    "processing", "analyzing", "i'll", "i will", "i should",
    "i'm going to", "i can", "i need", "i want",
    "looking at", "based on", "first,", "so,",
    "this is", "this seems", "it looks",
  ];

  const lines = thinking
    .split("\n")
    .map(l => l.trim())
    .filter(l => {
      if (!l) return false;
      const lower = l.toLowerCase();
      return !metaPrefixes.some(prefix => lower.startsWith(prefix));
    });

  return lines.length > 0 ? lines[0] : null;
}

async function requestTitle(ctx: ExtensionContext, firstMessage: string, config: TitleConfig): Promise<string> {
  const model = ctx.model;
  if (!model) {
    return "";
  }

  const cwd = ctx.cwd;
  let template = DEFAULT_TITLE_PROMPT;

  const templatePath = await resolveTemplatePath(cwd, config.templatePath);
  if (templatePath) {
    try {
      template = await fs.promises.readFile(templatePath, "utf-8");
    } catch (error) {
      console.error(`Failed to load template from ${templatePath}, using default:`, error);
    }
  }

  const prompt = renderTemplate(template, {
    firstMessage: firstMessage.slice(0, config.maxInputLength),
    cwd,
    timestamp: new Date().toISOString(),
  });

  let response;
  try {
    response = await ctx.modelRegistry.complete(
      model,
      {
        messages: [{
          role: "user",
          content: [{ type: "text", text: prompt }],
          timestamp: Date.now(),
        }],
      },
      {
        maxTokens: config.maxOutputTokens,
        sessionId: ctx.sessionManager?.getSessionId(),
        signal: ctx.signal,
      },
    );
  } catch (error) {
    console.error("[session-title] title request failed:", error);
    return "";
  }

  if (response.stopReason === "error") {
    console.error("[session-title] model error:", response.errorMessage ?? "unknown");
    return "";
  }

  const textContent = response.content.find(
    (c): c is { type: "text"; text: string } => c.type === "text",
  );
  if (textContent?.text) {
    return textContent.text;
  }

  const thinkingContent = response.content.find(
    (c): c is { type: "thinking"; thinking: string } => c.type === "thinking",
  );
  if (thinkingContent?.thinking) {
    return extractTitleFromThinking(thinkingContent.thinking) ?? "";
  }

  return "";
}

export default function sessionTitleExtension(pi: ExtensionAPI) {
  let titleSettled = false;
  let attempts = 0;
  let firstMessage: string | null = null;
  let sawInteractiveInput = false;
  let generation: Promise<void> | null = null;
  let sessionGenerationId = 0;
  const config = loadConfig();

  const canNameSession = typeof pi.getSessionName === "function" && typeof pi.setSessionName === "function";

  const maybeGenerateTitle = (message: string, ctx: ExtensionContext): Promise<void> => {
    if (titleSettled) {
      return Promise.resolve();
    }

    if (canNameSession && pi.getSessionName()) {
      applyTerminalTitle(ctx, pi.getSessionName());
      titleSettled = true;
      return Promise.resolve();
    }

    if (config.enabled === false || !canNameSession) {
      titleSettled = true;
      return Promise.resolve();
    }

    if (generation) {
      return generation;
    }

    if (!isPromptTitleCandidate(message) || !ctx.model) {
      return Promise.resolve();
    }

    if (!firstMessage) {
      firstMessage = message.trim();
    }

    const capturedGenerationId = sessionGenerationId;
    const capturedMessage = firstMessage;
    attempts += 1;

    generation = (async () => {
      try {
        const title = await requestTitle(ctx, capturedMessage, config);
        if (sessionGenerationId !== capturedGenerationId) {
          return;
        }

        const sanitized = sanitizeTitle(title);
        if (sanitized) {
          if (!pi.getSessionName()) {
            pi.setSessionName(sanitized);
          }
          applyTerminalTitle(ctx, pi.getSessionName() ?? sanitized);
          titleSettled = true;
          return;
        }

        if (attempts >= MAX_ATTEMPTS) {
          titleSettled = true;
        }
      } catch (error) {
        console.error("[session-title] generation failed:", error);
        if (attempts >= MAX_ATTEMPTS) {
          titleSettled = true;
        }
      } finally {
        if (sessionGenerationId === capturedGenerationId) {
          generation = null;
        }
      }
    })();

    return generation;
  };

  pi.on("input", async (event, ctx) => {
    if (event.source === "extension") {
      return;
    }
    sawInteractiveInput = true;

    const pending = maybeGenerateTitle(event.text, ctx);
    // Interactive: let the title arrive in the background. Print/JSON: finish first.
    if (!ctx.hasUI) {
      await pending;
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const prompt = event.messageType === "user" ? event.prompt : undefined;
    if (!prompt) {
      return;
    }

    if (sawInteractiveInput) {
      if (!ctx.hasUI) {
        await maybeGenerateTitle(prompt, ctx);
      }
      return;
    }

    await maybeGenerateTitle(prompt, ctx);
  });

  pi.on("session_info_changed", async (event, ctx) => {
    applyTerminalTitle(ctx, event.name);
  });

  pi.on("session_start", async (_event, ctx) => {
    sessionGenerationId++;
    titleSettled = false;
    attempts = 0;
    firstMessage = null;
    sawInteractiveInput = false;
    generation = null;

    const existingName = canNameSession ? pi.getSessionName() : undefined;
    if (existingName) {
      // Pi applies its prefixed terminal title after session_start; defer past it.
      setTimeout(() => {
        if (canNameSession && pi.getSessionName() === existingName) {
          applyTerminalTitle(ctx, existingName);
        }
      }, 0);
    }
  });
}
