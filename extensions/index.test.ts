import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import sessionTitleExtension from "./index.js";

vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    promises: {
      ...actual.promises,
      access: vi.fn(),
      readFile: vi.fn(),
    },
  };
});

type MockHandler = (event: any, ctx: Partial<ExtensionContext>) => Promise<unknown>;

const fsMock = fs as unknown as {
  promises: {
    access: ReturnType<typeof vi.fn>;
    readFile: ReturnType<typeof vi.fn>;
  };
};

function createMockPi() {
  const handlers: Record<string, MockHandler> = {};
  const pi = {
    on: vi.fn((event: string, handler: MockHandler) => {
      handlers[event] = handler;
      return () => {};
    }),
    getSessionName: vi.fn().mockReturnValue(undefined),
    setSessionName: vi.fn(),
  };
  return { pi: pi as unknown as ExtensionAPI, handlers };
}

function createModel() {
  return {
    id: "deepseek-v4.1-flash",
    provider: "opencode-go",
    name: "DeepSeek",
    api: "openai-completions" as never,
    baseUrl: "https://api.test.com",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 4096,
    maxTokens: 1024,
  } as NonNullable<ExtensionContext["model"]>;
}

function createMockContext(overrides?: Partial<ExtensionContext>) {
  const complete = vi.fn().mockResolvedValue({
    content: [{ type: "text", text: "Generated Title" }],
    stopReason: "stop",
  });
  const setTitle = vi.fn();
  const ctx = {
    cwd: "/tmp/project",
    hasUI: false,
    sessionManager: {
      getSessionId: vi.fn().mockReturnValue("session-123"),
    },
    model: createModel(),
    modelRegistry: { complete },
    ui: { setTitle },
    signal: undefined,
    ...overrides,
  } as unknown as Partial<ExtensionContext> & {
    modelRegistry: { complete: ReturnType<typeof vi.fn> };
  };
  return { ctx, complete, setTitle };
}

const inputEvent = (text: string, source = "interactive") => ({ text, source });

describe("sessionTitleExtension", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    fsMock.promises.access.mockRejectedValue(new Error("File not found"));
    fsMock.promises.readFile.mockRejectedValue(new Error("File not found"));
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("generates a title through modelRegistry.complete with the session id", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx, complete, setTitle } = createMockContext();
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("Explain why the sky is blue"), ctx);

    expect(complete).toHaveBeenCalledTimes(1);
    const [model, context, options] = complete.mock.calls[0];
    expect(model).toBe(ctx.model);
    const prompt = context.messages[0].content[0].text as string;
    expect(prompt).toContain("Explain why the sky is blue");
    expect(prompt).toContain("/tmp/project");
    expect(options).toMatchObject({ sessionId: "session-123", maxTokens: 400 });
    expect(pi.setSessionName).toHaveBeenCalledWith("Generated Title");
    expect(setTitle).toHaveBeenCalledWith("Generated Title - project");
  });

  it("sets a prefix-free terminal title when the session name changes", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx, setTitle } = createMockContext();
    sessionTitleExtension(pi);

    await handlers["session_info_changed"]({ type: "session_info_changed", name: "Renamed" }, ctx);

    expect(setTitle).toHaveBeenCalledWith("Renamed - project");
  });

  it("reapplies the prefix-free title for an existing session after session_start", async () => {
    vi.useFakeTimers();
    try {
      const { pi, handlers } = createMockPi();
      const { ctx, setTitle } = createMockContext();
      vi.mocked(pi.getSessionName).mockReturnValue("Existing");
      sessionTitleExtension(pi);

      await handlers["session_start"]({ type: "session_start", reason: "resume" }, ctx);
      await vi.runAllTimersAsync();

      expect(setTitle).toHaveBeenCalledWith("Existing - project");
    } finally {
      vi.useRealTimers();
    }
  });

  it("sanitizes quotes, newlines, and length", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx, complete } = createMockContext();
    complete.mockResolvedValue({
      content: [{ type: "text", text: `"Line1\n\nLine2 ${"A".repeat(100)}"` }],
      stopReason: "stop",
    });
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("Test"), ctx);

    const nameCall = vi.mocked(pi.setSessionName).mock.calls[0][0] as string;
    expect(nameCall.startsWith("Line1 Line2 A")).toBe(true);
    expect(nameCall.length).toBe(72);
  });

  it("uses template variables and PI_TITLE_MAX_INPUT truncation", async () => {
    fsMock.promises.access.mockResolvedValue(undefined);
    fsMock.promises.readFile.mockResolvedValue("{{firstMessage}}|{{cwd}}|{{timestamp}}");
    process.env.PI_TITLE_TEMPLATE = "./custom.md";
    process.env.PI_TITLE_MAX_INPUT = "10";
    const { pi, handlers } = createMockPi();
    const { ctx, complete } = createMockContext();
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("B".repeat(50)), ctx);

    const prompt = complete.mock.calls[0][1].messages[0].content[0].text as string;
    expect(prompt.startsWith(`${"B".repeat(10)}|/tmp/project|`)).toBe(true);
    expect(prompt).not.toContain("B".repeat(11));
  });

  it("discovers a project template at .pi/prompts/title.md", async () => {
    fsMock.promises.access.mockResolvedValueOnce(undefined);
    fsMock.promises.readFile.mockResolvedValue("Project: {{firstMessage}}");
    const { pi, handlers } = createMockPi();
    const { ctx, complete } = createMockContext();
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("Hello"), ctx);

    expect(fsMock.promises.readFile).toHaveBeenCalledWith(
      expect.stringContaining(".pi/prompts/title.md"),
      "utf-8",
    );
    expect(complete.mock.calls[0][1].messages[0].content[0].text).toBe("Project: Hello");
  });

  it("truncates to 72 characters", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx, complete } = createMockContext();
    complete.mockResolvedValue({
      content: [{ type: "text", text: "A".repeat(100) }],
      stopReason: "stop",
    });
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("Test"), ctx);

    expect(pi.setSessionName).toHaveBeenCalledWith("A".repeat(72));
  });

  it("extracts a title from thinking content when text is missing", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx, complete } = createMockContext();
    complete.mockResolvedValue({
      content: [{ type: "thinking", thinking: "Let me analyze this\nFix session naming" }],
      stopReason: "stop",
    });
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("Fix session naming"), ctx);

    expect(pi.setSessionName).toHaveBeenCalledWith("Fix session naming");
  });

  it("skips command-style and empty input", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx, complete } = createMockContext();
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("/help"), ctx);
    await handlers["input"](inputEvent("!ls"), ctx);
    await handlers["input"](inputEvent("$skill"), ctx);
    await handlers["input"](inputEvent("   "), ctx);

    expect(complete).not.toHaveBeenCalled();
    expect(pi.setSessionName).not.toHaveBeenCalled();
  });

  it("skips when the session already has a name", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx, complete } = createMockContext();
    vi.mocked(pi.getSessionName).mockReturnValue("Existing");
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("Hello"), ctx);

    expect(complete).not.toHaveBeenCalled();
    expect(pi.setSessionName).not.toHaveBeenCalled();
  });

  it("skips when disabled, without a model, or without modelRegistry.complete", async () => {
    process.env.PI_TITLE_ENABLED = "false";
    {
      const { pi, handlers } = createMockPi();
      const { ctx, complete } = createMockContext();
      sessionTitleExtension(pi);
      await handlers["input"](inputEvent("Hello"), ctx);
      expect(complete).not.toHaveBeenCalled();
    }
    delete process.env.PI_TITLE_ENABLED;
    {
      const { pi, handlers } = createMockPi();
      const { ctx, complete } = createMockContext({ model: undefined });
      sessionTitleExtension(pi);
      await handlers["input"](inputEvent("Hello"), ctx);
      expect(complete).not.toHaveBeenCalled();
    }
    {
      const { pi, handlers } = createMockPi();
      const { ctx } = createMockContext({
        modelRegistry: {} as ExtensionContext["modelRegistry"],
      });
      sessionTitleExtension(pi);
      await handlers["input"](inputEvent("Hello"), ctx);
      expect(pi.setSessionName).not.toHaveBeenCalled();
    }
  });

  it("does not settle on an error and retries once on the next prompt", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx, complete } = createMockContext();
    complete
      .mockResolvedValueOnce({ content: [], stopReason: "error", errorMessage: "400 MissingSessionID" })
      .mockResolvedValueOnce({ content: [{ type: "text", text: "Recovered" }], stopReason: "stop" });
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("First"), ctx);
    expect(pi.setSessionName).not.toHaveBeenCalled();

    await handlers["input"](inputEvent("Second"), ctx);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(pi.setSessionName).toHaveBeenCalledWith("Recovered");

    await handlers["input"](inputEvent("Third"), ctx);
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("stops after repeated empty results", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx, complete } = createMockContext();
    complete.mockResolvedValue({ content: [], stopReason: "stop" });
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("First"), ctx);
    await handlers["input"](inputEvent("Second"), ctx);
    await handlers["input"](inputEvent("Third"), ctx);

    expect(complete).toHaveBeenCalledTimes(2);
  });

  it("runs in the background for interactive sessions", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx, complete } = createMockContext({ hasUI: true });
    let resolve!: (value: unknown) => void;
    complete.mockReturnValue(new Promise((r) => { resolve = r; }));
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("Interactive prompt"), ctx);
    expect(pi.setSessionName).not.toHaveBeenCalled();

    resolve({ content: [{ type: "text", text: "Later Title" }], stopReason: "stop" });
    await vi.waitFor(() => {
      expect(pi.setSessionName).toHaveBeenCalledWith("Later Title");
    });
  });

  it("awaits the title when there is no UI (print/JSON mode)", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx } = createMockContext({ hasUI: false });
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("Print prompt"), ctx);

    expect(pi.setSessionName).toHaveBeenCalledWith("Generated Title");
  });

  it("falls back to before_agent_start when input never fires", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx, complete } = createMockContext({ hasUI: false });
    sessionTitleExtension(pi);

    await handlers["before_agent_start"]({ prompt: "Print mode prompt", messageType: "user" }, ctx);

    expect(complete).toHaveBeenCalledTimes(1);
    expect(pi.setSessionName).toHaveBeenCalledWith("Generated Title");
  });

  it("ignores extension-sourced input and uses before_agent_start instead", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx, complete } = createMockContext({ hasUI: false });
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("Extension text", "extension"), ctx);
    expect(complete).not.toHaveBeenCalled();

    await handlers["before_agent_start"]({ prompt: "Real prompt", messageType: "user" }, ctx);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("does not apply a stale title after session_start", async () => {
    const { pi, handlers } = createMockPi();
    const { ctx, complete } = createMockContext({ hasUI: true });
    let resolve!: (value: unknown) => void;
    complete.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    sessionTitleExtension(pi);

    await handlers["input"](inputEvent("First session"), ctx);
    await handlers["session_start"]({ type: "session_start", reason: "new" }, ctx);
    resolve({ content: [{ type: "text", text: "Stale" }], stopReason: "stop" });
    await new Promise((r) => setImmediate(r));
    expect(pi.setSessionName).not.toHaveBeenCalled();

    complete.mockResolvedValueOnce({
      content: [{ type: "text", text: "Fresh Title" }],
      stopReason: "stop",
    });
    await handlers["input"](inputEvent("New session"), ctx);
    await vi.waitFor(() => {
      expect(pi.setSessionName).toHaveBeenCalledWith("Fresh Title");
    });
  });
});
