/// <reference types="node" />
import { expect, it, vi } from "vitest";
import type { HostProcessOptions } from "./acp/host";
import { needsOwner, ClaudeRuntime, sessionTitle, voicePrompt } from "./runtime";
import { DEFAULT_CONFIG } from "./settings";

const AGENT = "a".repeat(64);
const CHANNEL = "c".repeat(36);
const ROOT = "e".repeat(64);

/** A stand-in for `claude-agent-acp`: answers prompts with `answer`, first
 * writing `said` as the agent's message, if given. */
function fakeClaude(answer: () => Record<string, unknown>, said?: string) {
  const received: { method: string; params: Record<string, unknown> }[] = [];
  let sessions = 0;
  const spawn = vi.fn(async (_id: string, options: HostProcessOptions = {}) => ({
    write: async (data: string) => {
      const { id, method, params } = JSON.parse(data);
      received.push({ method, params });
      if (id === undefined) return;
      const result =
        method === "initialize"
          ? { agentCapabilities: { mcpCapabilities: { http: true } } }
          : method === "session/new"
            ? { sessionId: `ses_${++sessions}`, configOptions: [] }
            : method === "session/prompt"
              ? answer()
              : {};
      if (method === "session/prompt" && said)
        setTimeout(() =>
          options.onStdout?.(
            `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: said } } } })}\n`,
          ),
        );
      setTimeout(() =>
        options.onStdout?.(
          `${JSON.stringify({ jsonrpc: "2.0", id, ...("error" in result ? result : { result }) })}\n`,
        ),
      );
    },
    end: async () => undefined,
    kill: async () => undefined,
    exited: new Promise<number | null>(() => undefined),
  }));
  return { spawn, received };
}

function fakeBuzz(admit = true) {
  const store = new Map<string, string>();
  const conversation = Object.freeze({
    key: `${CHANNEL}/${ROOT}`,
    channel: CHANNEL,
    root: ROOT,
    topLevel: false,
    where: "#general",
  });
  const harness = {
    conversation: vi.fn(async () => (admit ? conversation : undefined)),
    systemPrompt: vi.fn(async () => "SYSTEM PROMPT"),
    turnPrompt: vi.fn(async (_d: unknown, _c: unknown, options: { cursor?: string } = {}) => ({
      text: `TURN after ${options.cursor ?? "nothing"}`,
      cursor: JSON.stringify({ seen: 100 }),
      restore: vi.fn(),
    })),
    standalonePrompt: (_a: unknown, text: string) => text,
    tools: vi.fn(() => async () => ({})),
    reply: vi.fn(async () => undefined),
  };
  const agents = {
    harness,
    handle: (key: string) => ({ key, pubkey: AGENT, owner: "b".repeat(64), name: "Ada" }),
    relay: () => undefined,
    tools: () => [],
    storage: {
      keys: () => [...store.keys()],
      get: (key: string) => store.get(key) ?? null,
      set: async (key: string, value: string | null) => {
        if (value === null) store.delete(key);
        else store.set(key, value);
      },
    },
  };
  return { agents, harness, conversation, store };
}

function delivery() {
  const until: Promise<unknown>[] = [];
  return {
    until,
    value: {
      trigger: { type: "mention", event: { id: ROOT, tags: [["h", CHANNEL]] } },
      agent: { key: AGENT, pubkey: AGENT, owner: "b".repeat(64), name: "Ada" },
      config: DEFAULT_CONFIG,
      channelId: CHANNEL,
      signal: new AbortController().signal,
      workingUntil: (done: Promise<unknown>) => until.push(done),
      ignored: vi.fn(),
    },
  };
}

const memory = () => {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  } as unknown as Storage;
};

function runtime(buzz: ReturnType<typeof fakeBuzz>, spawn: unknown) {
  return new ClaudeRuntime(
    buzz.agents as never,
    {
      spawn,
      resolveDirectory: async (path: string) => path.replace(/^~/, "/home"),
      serveMcp: async () => ({
        url: "http://127.0.0.1:1/mcp",
        headers: [],
        close: async () => undefined,
        closed: new Promise(() => undefined),
      }),
    } as never,
    memory(),
  );
}

it("runs a mention as a turn with the kit's prompts, in the conversation's session", async () => {
  const buzz = fakeBuzz();
  const claude = fakeClaude(() => ({ stopReason: "end_turn" }));
  const oc = runtime(buzz, claude.spawn);
  const { value, until } = delivery();
  await oc.run(value as never);
  await Promise.all(until);

  expect(buzz.harness.conversation).toHaveBeenCalledWith(value, "thread");
  expect(buzz.harness.systemPrompt).toHaveBeenCalledWith(value, {
    scope: "thread",
    cwd: "~/.buzz",
    instructions: "",
  });
  expect(buzz.harness.tools).toHaveBeenCalledWith(
    value.agent,
    buzz.conversation,
    expect.anything(),
  );
  const opened = claude.received.find((m) => m.method === "session/new");
  expect(opened?.params.cwd).toBe("/home/.buzz");
  // Claude Code's Artifact tool is on by default.
  expect(opened?.params._meta).toEqual({
    claudeCode: { options: { env: { CLAUDE_CODE_ARTIFACT: "1" } } },
  });
  const prompt = claude.received.find((m) => m.method === "session/prompt");
  expect(JSON.stringify(prompt?.params)).toContain("TURN after nothing");
  expect(oc.conversations(AGENT)).toEqual([
    { key: `${CHANNEL}/${ROOT}`, at: expect.any(Number), sessions: ["ses_1"] },
  ]);
  expect(buzz.harness.reply).not.toHaveBeenCalled();

  // The next turn in the conversation reuses the session, from its cursor.
  const next = delivery();
  await oc.run(next.value as never);
  await Promise.all(next.until);
  expect(
    claude.received.filter((m) => m.method === "session/new"),
  ).toHaveLength(1);
  expect(buzz.harness.turnPrompt).toHaveBeenLastCalledWith(
    next.value,
    buzz.conversation,
    { cursor: JSON.stringify({ seen: 100 }) },
  );
  oc.dispose();
});

it("keeps Claude Code's Artifact tool off for an agent with Artifacts off", async () => {
  const buzz = fakeBuzz();
  const claude = fakeClaude(() => ({ stopReason: "end_turn" }));
  const oc = runtime(buzz, claude.spawn);
  const { value, until } = delivery();
  await oc.run({ ...value, config: { ...DEFAULT_CONFIG, artifacts: "off" } } as never);
  await Promise.all(until);
  const opened = claude.received.find((m) => m.method === "session/new");
  expect(opened?.params._meta).toEqual({
    claudeCode: { options: { env: { CLAUDE_CODE_ARTIFACT: "0" } } },
  });
  oc.dispose();
});

it("ignores what the kit does not admit", async () => {
  const buzz = fakeBuzz(false);
  const claude = fakeClaude(() => ({ stopReason: "end_turn" }));
  const oc = runtime(buzz, claude.spawn);
  const { value } = delivery();
  await oc.run(value as never);
  expect(value.ignored).toHaveBeenCalled();
  expect(claude.spawn).not.toHaveBeenCalled();
  oc.dispose();
});

it("says in the conversation when a turn fails, tagging the owner", async () => {
  const buzz = fakeBuzz();
  const claude = fakeClaude(() => ({
    error: { code: -32603, message: "Rate limited" },
  }));
  const oc = runtime(buzz, claude.spawn);
  const { value, until } = delivery();
  await oc.run(value as never);
  await Promise.all(until);
  await vi.waitFor(() =>
    expect(buzz.harness.reply).toHaveBeenCalledWith(
      value.agent,
      buzz.conversation,
      expect.stringContaining("Rate limited"),
      { notifyOwner: true },
    ),
  );
  oc.dispose();
});

it("names sessions after the agent and where they are", () => {
  expect(sessionTitle("Ada", "#general", ROOT)).toBe(
    `Ada · #general · ${ROOT.slice(0, 8)}`,
  );
  expect(sessionTitle(undefined, "DM")).toBe("Buzz agent · DM");
});

it("runs Huddle speech in the room's session, with its tools, and returns what to say", async () => {
  const buzz = fakeBuzz();
  // The kit's tools and replies refuse a conversation it did not admit, so
  // the voice turn must use the very object the kit hands back.
  const room = Object.freeze({ key: CHANNEL, channel: CHANNEL, topLevel: true, where: "DM" });
  buzz.harness.conversation.mockImplementation((async () => room) as never);
  const claude = fakeClaude(() => ({ stopReason: "end_turn" }), "It's sunny in Melbourne.");
  const oc = runtime(buzz, claude.spawn);
  const seat = {
    agent: { key: AGENT, name: "Ada", config: DEFAULT_CONFIG },
    conversation: { channelId: CHANNEL },
    config: DEFAULT_CONFIG,
    team: "",
  };
  const said = await oc.voiceTurn(seat as never, "What's the weather?");
  expect(said).toBe("It's sunny in Melbourne.");
  expect(buzz.harness.conversation).toHaveBeenCalledWith(
    expect.objectContaining({
      channelId: CHANNEL,
      agent: expect.objectContaining({ key: AGENT }),
      trigger: expect.objectContaining({
        type: "plugin",
        plugin: "claude-subscription",
        channel: CHANNEL,
        topLevel: true,
        text: "What's the weather?",
      }),
    }),
    "channel",
  );
  expect(buzz.harness.tools).toHaveBeenCalledWith(
    expect.objectContaining({ key: AGENT }),
    room,
    expect.anything(),
  );
  const prompt = claude.received.find((m) => m.method === "session/prompt");
  expect(JSON.stringify(prompt?.params)).toContain("What's the weather?");
  // The answer is posted as the agent's own message, with no label.
  expect(buzz.harness.reply).toHaveBeenCalledWith(
    expect.objectContaining({ key: AGENT }),
    room,
    "It's sunny in Melbourne.",
  );
  expect(oc.conversations(AGENT).map((c) => c.key)).toEqual([CHANNEL]);
  oc.dispose();
});

it("posts the owner's speech in the room under their name, as a plain message", async () => {
  const buzz = fakeBuzz();
  const room = Object.freeze({ key: CHANNEL, channel: CHANNEL, topLevel: true, where: "DM" });
  buzz.harness.conversation.mockImplementation((async () => room) as never);
  const oc = runtime(buzz, fakeClaude(() => ({ stopReason: "end_turn" }), "unused").spawn);
  const seat = {
    agent: { key: AGENT, name: "Ada", owner: "f".repeat(64), config: DEFAULT_CONFIG },
    conversation: { channelId: CHANNEL },
  };
  await oc.voicePost(seat as never, "owner", "Can you hear me?");
  await oc.voicePost(seat as never, "agent", "Yes, clearly.");
  const lines = buzz.harness.reply.mock.calls.map((call) => (call as unknown[])[2]);
  expect(lines).toEqual(["Owner: Can you hear me?", "Yes, clearly."]);
  expect(lines.join()).not.toContain("transcribed");
  oc.dispose();
});

it("says why when Buzz won't admit the Huddle's conversation", async () => {
  const buzz = fakeBuzz(false);
  const claude = fakeClaude(() => ({ stopReason: "end_turn" }), "unused");
  const oc = runtime(buzz, claude.spawn);
  const seat = {
    agent: { key: AGENT, name: "Ada", config: DEFAULT_CONFIG },
    conversation: { channelId: CHANNEL },
  };
  await expect(oc.voiceTurn(seat as never, "Hello?")).rejects.toThrow(/did not admit/);
  expect(buzz.harness.tools).not.toHaveBeenCalled();
  oc.dispose();
});

it("asks for a spoken answer to the owner's words", () => {
  const prompt = voicePrompt("DM", 'Say "hi"');
  expect(prompt).toContain('"Say \\"hi\\""');
  expect(prompt).toContain("read aloud");
});

it("knows when a send asks for the owner", () => {
  const owner = "b".repeat(64);
  expect(needsOwner({ text: "Done", mentions: [owner] }, owner, "Brendon")).toBe(true);
  expect(needsOwner({ text: "@Brendon which one?" }, owner, "Brendon")).toBe(true);
  expect(needsOwner({ text: "Waiting on Brendon" }, owner, "Brendon")).toBe(false);
  expect(needsOwner({ text: "@Brendonx hi" }, owner, "Brendon")).toBe(false);
  expect(needsOwner({ text: "Hi", mentions: ["c".repeat(64)] }, owner, undefined)).toBe(false);
});
