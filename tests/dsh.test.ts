/**
 * DSH (DeepSeek Harness) adapter: module shape, tool parity with the opencode hosts, the
 * surface planner, and the pre-step release pass.
 *
 * The release pass is exercised against the REAL surface fold of the installed DSH
 * (`foldSurface` from @deepseek-ai/dsh-session-store): every event the adapter appends is
 * replayed through the canonical validator, so "the replacement passes
 * `assertToolResultRewrite`" is proven here, not assumed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Context } from "@deepseek-ai/cordis";
import { foldSurface } from "@deepseek-ai/dsh-session-store";
import {
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  type Message,
  type ToolCallId,
} from "@deepseek-ai/dsh-llm";
import { projectToolSchema, type ToolDefinition, type ToolRunContext } from "@deepseek-ai/dsh-tools";
import { loadConfigFromPaths, sharedHomeConfigPaths, DEFAULT_CONFIG } from "../src/config.js";
import { isOkfPlaceholder } from "../src/registry.js";
import { createOkfRuntime } from "../src/runtime.js";
import { PluginState } from "../src/state.js";
import { buildToolSpecs, jsonArgs } from "../src/tools.js";
import {
  apply,
  dshConfigPaths,
  inject,
  name,
  toParameterSpec,
  PLUGIN_NAME,
  Config,
} from "../src/dsh/index.js";
import {
  buildSessionView,
  NUDGE_TAG,
  planStep,
  releaseAppendArgs,
  resultText,
  textOf,
  type SurfaceEventLike,
} from "../src/dsh/surface.js";

const root = resolve(import.meta.dir, "..");
let tmp = "";
let project = "";
let savedHome: string | undefined;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "okf-dsh-"));
  project = join(tmp, "project");
  await mkdir(project, { recursive: true });
  // The fixture becomes a bundle named after its directory ("kb").
  await cp(join(root, "fixtures", "sample-bundle"), join(project, "kb"), { recursive: true });
  savedHome = process.env.DSH_HOME;
  // Isolate config loading from the real ~/.dsh (the global okf.jsonc layer).
  process.env.DSH_HOME = join(tmp, "home");
});
afterAll(async () => {
  if (savedHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = savedHome;
  await rm(tmp, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRec = Record<string, any>;

/** A Cordis context stub that records registrations instead of mounting them. */
function mockContext() {
  const tools: ToolDefinition[] = [];
  const sections: AnyRec[] = [];
  const listeners = new Map<string, Array<(payload: any, next?: any) => Promise<any>>>();
  const ctx = {
    tools: { register: (t: ToolDefinition) => (tools.push(t), () => true) },
    systemPrompt: { section: (s: AnyRec) => (sections.push(s), () => true) },
    on: (event: string, fn: (payload: any, next?: any) => Promise<any>) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => true;
    },
  };
  return { ctx: ctx as unknown as Context, tools, sections, listeners };
}

const human = (text: string): Message =>
  createUserMessage({ content: [{ type: "text", text }], source: { kind: "user" } });

/**
 * A session stub whose `append` goes through the canonical surface fold: an event the
 * real validator would refuse throws here too, and `surface.nodes` is the fold's answer.
 */
function fakeSession(cwd: string) {
  const log: AnyRec[] = [];
  let nodes: number[] = [];
  const commit = (type: string, data: unknown, opts?: Record<string, unknown>): AnyRec => {
    const event: AnyRec = { type, seq: log.length, time: Date.now(), data, ...(opts ?? {}) };
    nodes = [...(foldSurface([...log, event] as never).nodes as number[])];
    log.push(event);
    return event;
  };
  commit("system/message", createSystemMessage("You are a test harness."), { surfaceOp: "append" });
  const session = {
    header: { cwd },
    surface: { get nodes() { return nodes; } },
    readEvents: async (from?: number, to?: number) => log.slice(from ?? 0, to ?? log.length),
    append: (type: string, data: unknown, opts: unknown) => commit(type, data, opts as Record<string, unknown>),
  };
  return { session, log, commit };
}

function readInto(s: ReturnType<typeof fakeSession>, callId: string, id: string, text: string): void {
  s.commit("tool/call", { turn: 1, step: 1, callId, name: "okf_read", arguments: JSON.stringify({ id, bundle: "kb" }) });
  s.commit(
    "tool/result",
    { turn: 1, step: 1, message: createToolResultMessage({ callId: callId as ToolCallId, content: [{ type: "text", text }], isError: false }) },
    { surfaceOp: "append" },
  );
}

const execFor = (agent: unknown, name = "okf_list"): ToolRunContext =>
  ({
    agent,
    callId: "call-1",
    name,
    arguments: {},
    signal: new AbortController().signal,
  }) as unknown as ToolRunContext;

async function runPreStep(
  listeners: Map<string, Array<(payload: any, next?: any) => Promise<any>>>,
  agent: unknown,
  incoming: Message[],
  turn: number,
) {
  const fn = listeners.get("agent/pre-step")![0]!;
  return fn(
    { agent, messages: incoming, turn, step: 1, signal: new AbortController().signal },
    async () => ({ kind: "enter" as const, messages: incoming }),
  );
}

async function fireCreated(
  listeners: Map<string, Array<(payload: any, next?: any) => Promise<any>>>,
  agent: unknown,
): Promise<void> {
  for (const fn of listeners.get("agent/created") ?? []) await fn({ agent, source: "fresh" });
}

describe("module shape (Cordis plugin)", () => {
  test("exports what a bundle row loads", () => {
    expect(name).toBe(PLUGIN_NAME);
    expect(name).toBe("okf-context");
    expect([...inject].sort()).toEqual(["agents", "systemPrompt", "tools"]);
    expect(typeof apply).toBe("function");
    expect(Config).toBeDefined();
  });

  test("config layers: ~/.agents → $DSH_HOME/okf.jsonc → <cwd>/.agents → .dsh → row config", async () => {
    const paths = dshConfigPaths("/p");
    // The shared cross-agent layers come first (the same files opencode and the CLI read).
    expect(paths.slice(0, 2)).toEqual(sharedHomeConfigPaths());
    expect(paths[2]).toBe(join(process.env.DSH_HOME!, "okf.jsonc"));
    expect(paths[4]).toBe(join("/p", ".agents", "okf.jsonc"));
    expect(paths[6]).toBe(join("/p", ".dsh", "okf.jsonc"));
    // A home of its own, so the global layer written here leaks into no other test.
    const isolated = join(tmp, "home-layered");
    process.env.DSH_HOME = isolated;
    try {
      await mkdir(isolated, { recursive: true });
      await mkdir(join(tmp, "layered", ".agents"), { recursive: true });
      await mkdir(join(tmp, "layered", ".dsh"), { recursive: true });
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        join(isolated, "okf.jsonc"),
        JSON.stringify({ unload: { afterTurns: 7 }, debug: true }),
      );
      // The shared project layer: cross-agent defaults usable by opencode/DSH alike.
      await writeFile(
        join(tmp, "layered", ".agents", "okf.jsonc"),
        '{ "unload": { "afterTurns": 5 }, "protectedConcepts": ["tables/*"] } // jsonc',
      );
      // The DSH-specific layer overrides the shared layer at the same level.
      await writeFile(join(tmp, "layered", ".dsh", "okf.jsonc"), '{ "unload": { "afterTurns": 3 } }');
      const cfg = await loadConfigFromPaths(dshConfigPaths(join(tmp, "layered")), {
        unload: { keepRecent: 1 },
      });
      expect(cfg.unload.afterTurns).toBe(3); // .dsh wins over the shared .agents layer
      expect(cfg.unload.keepRecent).toBe(1); // row config on top
      expect(cfg.debug).toBe(true); // inherited from the DSH home layer
      expect(cfg.protectedConcepts).toEqual(["tables/*"]); // inherited from the shared layer
    } finally {
      process.env.DSH_HOME = join(tmp, "home");
    }
  });
});

describe("tools: same wording, DSH parameter DSL", () => {
  const specs = buildToolSpecs(DEFAULT_CONFIG, new PluginState());
  const mocked = mockContext();

  beforeAll(async () => {
    await apply(mocked.ctx, { unload: { afterTurns: 1, keepRecent: 1 } });
  });

  test("seven tools registered in the neutral order", () => {
    expect(mocked.tools.map((t) => t.name)).toEqual(specs.map((s) => s.name));
    expect(mocked.tools.map((t) => t.description)).toEqual(specs.map((s) => s.description));
  });

  test("compiled parameter schema matches the opencode 2.x JSON Schema", () => {
    for (const [i, def] of mocked.tools.entries()) {
      const expected = jsonArgs(specs[i]!.args) as unknown as AnyRec;
      const actual = projectToolSchema(def, false).parameters as AnyRec;
      expect(Object.keys(actual.properties)).toEqual(Object.keys(expected.properties));
      expect([...(actual.required ?? [])].sort()).toEqual([...(expected.required ?? [])].sort());
      for (const [key, p] of Object.entries(expected.properties) as Array<[string, AnyRec]>) {
        const a = actual.properties[key];
        expect(a.type).toBe(p.type);
        expect(a.description).toBe(p.description);
        if (p.enum) expect([...a.enum]).toEqual([...p.enum]);
        if (p.items) expect(a.items.type).toBe("string");
      }
    }
  });

  test("DSL mapping covers every ArgSpec type", () => {
    expect(
      toParameterSpec({
        id: { type: "string", description: "concept id" },
        max: { type: "number", optional: true, description: "n" },
        all: { type: "boolean", optional: true, description: "b" },
        ids: { type: "string[]", optional: true, description: "batch" },
        mode: { type: "enum", enum: ["create", "update"], optional: true, description: "m" },
      }),
    ).toEqual({
      id: { type: "string", description: "concept id", required: true },
      max: { type: "number", description: "n" },
      all: { type: "boolean", description: "b" },
      ids: { type: "array", items: { type: "string" }, description: "batch" },
      mode: { type: "string", enum: ["create", "update"], description: "m" },
    });
  });

  test("execution equals the opencode hosts' operations for the calling agent's directory", async () => {
    const agent = { id: "session-tools", session: { header: { cwd: project } } };
    const exec = execFor(agent);
    const cfg = await loadConfigFromPaths(dshConfigPaths(project), {});
    const listOut = (await mocked.tools[0]!.execute({}, exec)) as string;
    expect(listOut).toContain("kb");
    // Same operations layer as the opencode hosts (1.x and 2.x records run these specs;
    // their parity is pinned in tests/v2.test.ts — here only the DSH path is checked).
    const refRuntime = createOkfRuntime(project, cfg, new PluginState());
    const ref = buildToolSpecs(cfg, refRuntime.st);
    expect(await ref[0]!.run({}, { sessionID: "session-tools", directory: project })).toBe(listOut);
    const read = mocked.tools.find((t) => t.name === "okf_read")!;
    const full = (await read.execute(
      { id: "tables/customers", bundle: "kb" },
      execFor(agent, "okf_read"),
    )) as string;
    expect(full).toContain("customers");
    expect(isOkfPlaceholder(full)).toBe(false);
    // The remote-bundle write guard is the shared operation layer's; reads dominate here.
    const refs = mocked.tools.find((t) => t.name === "okf_refs")!;
    expect(await refs.execute({ id: "tables/customers", bundle: "kb" }, execFor(agent, "okf_refs"))).toContain(
      "Reference graph",
    );
  });

  test("a directory with enabled: false answers instead of failing", async () => {
    const disabled = join(tmp, "disabled");
    await mkdir(join(disabled, ".dsh"), { recursive: true });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(disabled, ".dsh", "okf.jsonc"), JSON.stringify({ enabled: false }));
    const agent = { id: "session-off", session: { header: { cwd: disabled } } };
    expect(await mocked.tools[0]!.execute({}, execFor(agent))).toContain("disabled");
  });

  test("system prompt: one manifest section, filled once the agent's bundles are loaded", async () => {
    expect(mocked.sections.length).toBe(1);
    const section = mocked.sections[0]!;
    expect(section.name).toBe("okf-context/manifest");
    expect(section.order).toBe(3200);
    expect(section.interpolate).toBe(false);
    const agent = { id: "session-prompt", session: { header: { cwd: project } } };
    expect(section.text({ session: { header: { cwd: join(tmp, "nowhere") } } })).toBe("");
    await fireCreated(mocked.listeners, agent);
    const text: string = section.text({ session: agent.session });
    expect(text).toContain("kb");
    expect(text).toContain("okf_read");
    expect(text.length).toBeGreaterThan(50);
    expect(text.length).toBeLessThanOrEqual(DEFAULT_CONFIG.disclosure.maxManifestChars);
    // The inlined index is part of the L0 section, not only the instruction block.
    expect(text).toContain("- active_customers [Metric] — Count of distinct customers");
    expect(text).toContain("(id: metrics/active_customers)");
    expect(text).not.toContain("Start: okf_list");
  });

  test("system prompt honors disclosure.inlineIndex:false from the project's .dsh/okf.jsonc", async () => {
    // Same adapter, config-driven: the DSH config layer must reach renderManifest, not
    // just the defaults baked into the test above.
    const { mkdir, cp, writeFile } = await import("node:fs/promises");
    const counts = join(tmp, "counts-mode");
    await mkdir(join(counts, ".dsh"), { recursive: true });
    await cp(join(root, "fixtures", "sample-bundle"), join(counts, "kb"), { recursive: true });
    await writeFile(join(counts, ".dsh", "okf.jsonc"), '{ "disclosure": { "inlineIndex": false } }');
    const agent = { id: "session-counts", session: { header: { cwd: counts } } };
    await fireCreated(mocked.listeners, agent);
    const text: string = mocked.sections[0]!.text({ session: agent.session });
    expect(text).toContain('Start: okf_list(bundle: "kb")');
    expect(text).not.toContain("- active_customers [Metric]");
    expect(text).toContain("Knowledge loads progressively");
  });
});

describe("remote knowledge base: served, never writable, through the DSH tools", () => {
  // A real local git repository plays the "remote" (file:// URL), like tests/sync.test.ts;
  // the shared cache is redirected so the real ~/.cache/opencode-okf is never touched.
  const mocked = mockContext();
  const git = (cwd: string, ...args: string[]) =>
    promisify(execFile)("git", ["-c", "user.email=t@t.test", "-c", "user.name=tester", ...args], {
      cwd,
    });
  let origin = "";
  let remoteProject = "";
  let cacheDir = "";
  let savedCache: string | undefined;

  beforeAll(async () => {
    savedCache = process.env.OKF_REMOTE_CACHE;
    cacheDir = join(tmp, "remote-cache");
    process.env.OKF_REMOTE_CACHE = cacheDir;
    origin = join(tmp, "origin");
    await mkdir(join(origin, "kb", "tables"), { recursive: true });
    await writeFile(join(origin, "kb", "index.md"), '---\nokf_version: "0.2"\n---\n# KB\n');
    await writeFile(join(origin, "kb", "log.md"), "");
    await writeFile(
      join(origin, "kb", "tables", "customers.md"),
      '---\ntype: "Table"\ntitle: "Customers"\ndescription: "customer table"\n---\n# Customers\n\nprimary table\n',
    );
    await git(origin, "init", "-b", "main");
    await git(origin, "add", "-A");
    await git(origin, "commit", "-m", "init kb");
    remoteProject = join(tmp, "remote-project");
    await mkdir(join(remoteProject, ".dsh"), { recursive: true });
    await writeFile(
      join(remoteProject, ".dsh", "okf.jsonc"),
      JSON.stringify({ remotes: [{ url: `file://${origin}`, name: "team-wiki" }] }),
    );
    await apply(mocked.ctx, {});
  }, 60_000);

  afterAll(() => {
    if (savedCache === undefined) delete process.env.OKF_REMOTE_CACHE;
    else process.env.OKF_REMOTE_CACHE = savedCache;
  });

  test("okf_read serves the synced bundle; okf_write refuses it and writes nothing", async () => {
    const agent = { id: "session-remote", session: { header: { cwd: remoteProject } } };
    await fireCreated(mocked.listeners, agent);
    const read = mocked.tools.find((t) => t.name === "okf_read")!;
    const out = (await read.execute(
      { id: "tables/customers", bundle: "team-wiki" },
      execFor(agent, "okf_read"),
    )) as string;
    expect(out).toContain("primary table");
    const write = mocked.tools.find((t) => t.name === "okf_write")!;
    // The adapter lets the shared operation throw; DSH's runner turns that into an
    // `Error: …` isError result, so the model sees the reason — same as the opencode hosts.
    await expect(
      write.execute(
        { bundle: "team-wiki", mode: "create", id: "tables/new", type: "Table", body: "# New" },
        execFor(agent, "okf_write"),
      ),
    ).rejects.toThrow(/remote \(git-synced\) knowledge base — read-only/);
    await expect(write.execute({ bundle: "team-wiki", mode: "delete", id: "tables/customers" }, execFor(agent, "okf_write")))
      .rejects.toThrow(/remote \(git-synced\) knowledge base — read-only/);
    // Neither the source repository nor the synced checkout gained or lost a file.
    await expect(stat(join(origin, "kb", "tables", "new.md"))).rejects.toThrow();
    expect(await stat(join(origin, "kb", "tables", "customers.md"))).toBeDefined();
    const files = await readdir(cacheDir, { recursive: true });
    expect(files.some((f) => f.endsWith("new.md"))).toBe(false);
    expect(files.some((f) => f.endsWith("customers.md"))).toBe(true);
  }, 60_000);
});

describe("surface view and planner (pure)", () => {
  const events: SurfaceEventLike[] = [
    { seq: 1, type: "user/message", data: { role: "user", content: [{ type: "text", text: "hi" }], source: { kind: "user" } } },
    { seq: 2, type: "user/message", data: { role: "user", content: [{ type: "text", text: "time is noon" }], source: { kind: "dsh-time-context" } } },
    { seq: 3, type: "user/message", data: { role: "user", content: [{ type: "text", text: `x\n${NUDGE_TAG}\n(okf) …` }], source: { kind: "okf-context" } } },
    { seq: 4, type: "tool/call", data: { callId: "c1", name: "okf_read", arguments: JSON.stringify({ id: "a", bundle: "b" }) } },
    { seq: 5, type: "tool/result", data: { turn: 1, step: 1, message: { toolCallId: "c1", content: [{ type: "text", text: "FULL-A" }] } } },
    { seq: 6, type: "tool/call", data: { callId: "c2", name: "bash", arguments: "{}" } },
    { seq: 7, type: "tool/result", data: { turn: 1, step: 1, message: { toolCallId: "c2", content: [{ type: "text", text: "ls" }] } } },
    { seq: 8, type: "tool/call", data: { callId: "c3", name: "okf_read", arguments: JSON.stringify({ id: "gone", bundle: "b" }) } },
    { seq: 9, type: "tool/result", data: { turn: 1, step: 1, message: { toolCallId: "c3", isError: true, content: [{ type: "text", text: "boom" }] } } },
    { seq: 10, type: "tool/call", data: { callId: "c4", name: "okf_read", arguments: JSON.stringify({ id: "old", bundle: "b" }) } },
    {
      seq: 11,
      type: "tool/result",
      data: { turn: 1, step: 1, message: { toolCallId: "c4", content: [{ type: "text", text: '[OKF] concept "old" auto-unloaded — x.' }] } },
    },
    { seq: 12, type: "request/header", data: {} },
  ];
  const isHumanPrompt = (m: { source?: { kind?: string } } | undefined) => m?.source?.kind === undefined || m.source.kind === "user";

  test("projects only what the pass needs, in log order", () => {
    const view = buildSessionView(events, [human("next")], isHumanPrompt);
    expect(view.slots.map((s) => [s.seq, s.callId, s.tool, s.before])).toEqual([[5, "c1", "okf_read", "FULL-A"]]);
    // one human prompt from the log, the injected time snapshot is not a turn, the nudge is skipped
    expect(view.input.messages.map((m) => m.info.role as string)).toEqual(["user", "injected", "tool", "user"]);
    expect(view.lastUserText).toBe("next");
    expect(resultText(events[4]!.data as never)).toBe("FULL-A");
    expect(textOf([{ type: "text", text: "a" }, { type: "image" }, { content: [{ type: "text", text: "b" }] }])).toBe("ab");
  });

  test("without the predicate every user/message counts", () => {
    const view = buildSessionView(events);
    expect(view.input.messages.filter((m) => m.info.role === "user").length).toBe(2); // nudge still skipped
  });

  test("release append args: replace exactly the slot's own node, only content changes", () => {
    const { type, data, options } = releaseAppendArgs(events[4]!, { after: "[OKF] gone" });
    expect(type).toBe("tool/result");
    expect(options).toEqual({ surfaceOp: { op: "replace", startSeq: 5, endSeq: 5 }, sourceEventSeqs: [5] });
    expect(data).toEqual({
      turn: 1,
      step: 1,
      message: { toolCallId: "c1", content: [{ type: "text", text: "[OKF] gone" }] },
    });
    expect(() => releaseAppendArgs({ seq: 1, type: "tool/result", data: { turn: 1 } }, { after: "x" })).toThrow();
  });

  test("isOkfPlaceholder recognizes every placeholder kind and nothing else", () => {
    expect(isOkfPlaceholder('[OKF] concept "a" auto-unloaded — 1 chars freed. …')).toBe(true);
    expect(isOkfPlaceholder("[OKF] batch of 2 concepts auto-unloaded — …")).toBe(true);
    expect(isOkfPlaceholder('[OKF] earlier read of "a" deduplicated — …')).toBe(true);
    expect(isOkfPlaceholder('[OKF] search results for "q" released — …')).toBe(true);
    expect(isOkfPlaceholder('[OKF] earlier okf_search for "q" deduplicated — …')).toBe(true);
    expect(isOkfPlaceholder("# customers\n- id: tables/customers")).toBe(false);
    expect(isOkfPlaceholder("[OKF] is a convention some teams use")).toBe(false);
  });

  test("planStep: keepRecent protects the latest read, older ones age out", () => {
    const reads = ["a", "b"].map((id, i) => ({
      seq: 10 + i * 2,
      type: "tool/result",
      data: {
        turn: 1,
        step: 1,
        message: { toolCallId: `c${i}`, content: [{ type: "text", text: `FULL-${id}-${"x".repeat(50)}` }] },
      },
    }));
    const calls = ["a", "b"].map((id, i) => ({
      seq: 9 + i * 2,
      type: "tool/call",
      data: { callId: `c${i}`, name: "okf_read", arguments: JSON.stringify({ id, bundle: "b" }) },
    }));
    const log = [
      { seq: 1, type: "user/message", data: { content: [{ type: "text", text: "go" }] } },
      calls[0]!,
      reads[0]!,
      calls[1]!,
      reads[1]!,
    ];
    const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as typeof DEFAULT_CONFIG;
    cfg.unload.afterTurns = 1;
    cfg.unload.keepRecent = 1;
    const st = new PluginState();
    const view = buildSessionView(log, [{ content: [{ type: "text", text: "turn 2" }] }]);
    const plan = planStep(view, cfg, [], "s", st);
    expect(plan.releases.map((r) => [r.seq, r.before.slice(0, 6)])).toEqual([[10, "FULL-a"]]);
    // No bundles passed: the "concept no longer resolvable" placeholder form.
    expect(plan.releases[0]!.after).toStartWith('[OKF] concept "a" (b) auto-unloaded');
    expect(isOkfPlaceholder(plan.releases[0]!.after)).toBe(true);
    expect(plan.counts.unloaded).toBe(1);
    // Manual unload wins over keepRecent.
    st.unload("s", "b::b");
    const again = planStep(buildSessionView(log, [{ content: [{ type: "text", text: "turn 2" }] }]), cfg, [], "s", st);
    expect(again.releases.map((r) => r.seq)).toEqual([10, 12]);
  });
});

describe("pre-step release pass against the real surface fold", () => {
  const mocked = mockContext();
  let s!: ReturnType<typeof fakeSession>;
  const agent = { id: "session-release", session: undefined as unknown as ReturnType<typeof fakeSession>["session"] };

  beforeAll(async () => {
    await apply(mocked.ctx, { unload: { afterTurns: 1, keepRecent: 1 } });
    s = fakeSession(project);
    s.commit("user/message", human("read customers and orders"), { surfaceOp: "append" }); // seq 1, turn 1
    readInto(s, "c1", "tables/customers", `FULL-CUSTOMERS ${"x".repeat(400)}`); // seq 2 call, seq 3 result
    readInto(s, "c2", "tables/orders", `FULL-ORDERS ${"y".repeat(300)}`); // seq 4 call, seq 5 result
    agent.session = s.session;
    await fireCreated(mocked.listeners, agent);
  });

  test("turn 2: the older read is shadowed by a validator-approved replacement", async () => {
    const logBefore = s.log.length;
    const turn2 = human("go on");
    const decision = await runPreStep(mocked.listeners, agent, [turn2], 2);
    expect(decision).toEqual({ kind: "enter", messages: [turn2] });
    expect(s.log.length).toBe(logBefore + 1);
    const repl = s.log[logBefore]!;
    expect(repl.type).toBe("tool/result");
    expect(repl.surfaceOp).toEqual({ op: "replace", startSeq: 3, endSeq: 3 });
    expect(repl.sourceEventSeqs).toEqual([3]);
    const { content: originalContent, ...originalRest } = s.log[3]!.data.message;
    const { content, ...rest } = repl.data.message;
    expect(rest).toEqual(originalRest);
    expect(repl.data.turn).toBe(s.log[3]!.data.turn);
    expect(content).toHaveLength(1);
    expect(content[0].text).toStartWith('[OKF] concept "tables/customers" auto-unloaded');
    expect(content[0].text.length).toBeLessThan(originalContent[0].text.length);
    expect(Object.isFrozen(content)).toBe(true);
    // tool/call events are log-only: the surface is system, user, two results — the
    // replacement (seq 6) takes the shadowed node's position, ahead of the later result.
    expect(s.session.surface.nodes).toEqual([0, 1, 6, 5]);
    // the stored row is untouched
    expect(s.log[3]!.data.message.content[0].text).toStartWith("FULL-CUSTOMERS");
  });

  test("the validator only tolerates a content change", () => {
    const original = s.log[5]!; // orders' result: still on the surface
    const logBefore = s.log.length;
    expect(() =>
      s.commit(
        "tool/result",
        { ...original.data, turn: 9, message: { ...original.data.message, content: [{ type: "text", text: "x" }] } },
        { surfaceOp: { op: "replace", startSeq: 5, endSeq: 5 }, sourceEventSeqs: [5] },
      ),
    ).toThrow(/may change only content/);
    // …and a range that left the surface (already shadowed) is refused outright.
    expect(() =>
      s.commit(
        "tool/result",
        { ...s.log[3]!.data, message: { ...s.log[3]!.data.message, content: [{ type: "text", text: "x" }] } },
        { surfaceOp: { op: "replace", startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3] },
      ),
    ).toThrow(/not found in surface/);
    expect(s.log.length).toBe(logBefore); // refused before entering the log
  });

  test("turn 3: released results stay released — nothing is appended twice", async () => {
    s.commit("user/message", human("go on"), { surfaceOp: "append" }); // seq 7
    const before = s.log.length;
    const turn3 = human("and now");
    const decision = await runPreStep(mocked.listeners, agent, [turn3], 3);
    expect(s.log.length).toBe(before); // orders is the most recent read: protected
    expect(decision.messages).toEqual([turn3]);
  });

  test("okf_unload shadows even the most recent read on the next step", async () => {
    const unload = mocked.tools.find((t) => t.name === "okf_unload")!;
    const out = await unload.execute({ id: "tables/orders", bundle: "kb" }, execFor(agent, "okf_unload"));
    expect(typeof out).toBe("string");
    s.commit("user/message", human("and now"), { surfaceOp: "append" }); // seq 8
    const before = s.log.length;
    await runPreStep(mocked.listeners, agent, [human("turn 4")], 4);
    expect(s.log.length).toBe(before + 1);
    const repl = s.log[before]!;
    expect(repl.surfaceOp).toEqual({ op: "replace", startSeq: 5, endSeq: 5 });
    expect(repl.data.message.content[0].text).toStartWith('[OKF] concept "tables/orders" auto-unloaded');
  });

  test("a failing append never fails the step", async () => {
    const broken = fakeSession(project);
    const agent2 = { id: "session-broken", session: broken.session };
    broken.commit("user/message", human("read"), { surfaceOp: "append" });
    readInto(broken, "k1", "tables/customers", `FULL ${"x".repeat(200)}`);
    readInto(broken, "k2", "tables/orders", `FULL ${"y".repeat(200)}`);
    broken.session.append = () => {
      throw new Error("store is read-only");
    };
    const errors: string[] = [];
    const original = console.error;
    console.error = (line: string) => errors.push(line);
    try {
      const incoming = [human("next")];
      const decision = await runPreStep(mocked.listeners, agent2, incoming, 2);
      expect(decision).toEqual({ kind: "enter", messages: incoming });
    } finally {
      console.error = original;
    }
    expect(errors.some((e) => e.includes("[dsh-plugin-okf-context] release pass failed: store is read-only"))).toBe(true);
  });
});

describe("soft nudge enters as a plugin-sourced, logged user message", () => {
  const mocked = mockContext();
  const s = fakeSession(project);
  const agent = { id: "session-nudge", session: s.session };

  beforeAll(async () => {
    await apply(mocked.ctx, { unload: { afterTurns: 1, keepRecent: 1 }, nudge: { threshold: 100, frequency: 3 } });
    s.commit("user/message", human("read the big one"), { surfaceOp: "append" });
    readInto(s, "n1", "tables/customers", `BIG ${"z".repeat(400)}`);
    await fireCreated(mocked.listeners, agent);
  });

  test("injected once, committable, and not counted as a user turn", async () => {
    const turn2 = human("more");
    const d1 = await runPreStep(mocked.listeners, agent, [turn2], 2);
    expect(d1.kind).toBe("enter");
    expect(d1.messages.length).toBe(2);
    const nudge = d1.messages[1]!;
    expect(nudge.role).toBe("user");
    expect((nudge.source as AnyRec).kind).toBe("okf-context");
    const text = textOf(nudge.content);
    expect(text).toContain("<system-reminder>");
    expect(text).toContain(NUDGE_TAG);
    expect(text).toContain("okf_unload");
    expect(Object.isFrozen(nudge)).toBe(true);
    // DSH would commit it as a user/message: the canonical fold must accept the source.
    s.commit("user/message", nudge, { surfaceOp: "append" });
    s.commit("user/message", turn2, { surfaceOp: "append" });
    // Throttled: the next turn carries no second nudge, and the nudge did not age the read.
    const d2 = await runPreStep(mocked.listeners, agent, [human("again")], 3);
    expect(d2.messages.length).toBe(1);
    expect(s.log.filter((e) => e.type === "tool/result" && e.surfaceOp?.op === "replace").length).toBe(0);
  });
});
