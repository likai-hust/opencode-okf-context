/**
 * opencode 2.x compatibility tests.
 *
 * opencode 2.x changed the plugin contract (object default export with `id` + `setup`,
 * imperative hook registration, one `session.context` event over model messages). These
 * tests pin the adapter against regressions in three places:
 *   - the module shape both plugin generations must accept,
 *   - parity of the 2.x tool definitions with the 1.x ones (same wording contract),
 *   - the message rewrite: outbound-only (never mutates what opencode handed us).
 */
import { test, expect, describe } from "bun:test";
import { join } from "node:path";
import { tool } from "@opencode-ai/plugin";
import okfPlugin, { OkfPlugin, setup, PLUGIN_ID } from "../src/index.js";
import { buildTools, buildV2Tools, jsonArgs } from "../src/tools.js";
import {
  transformV2Context,
  rewriteV2Messages,
  type V2ContextEvent,
  type V2Message,
  type V2Part,
} from "../src/v2.js";
import { PluginState, state } from "../src/state.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { PLUGIN_VERSION } from "../src/version.js";
import type { Bundle, Concept } from "../src/types.js";

const PROJECT = join(import.meta.dir, "..");
/** Same deterministic options the 1.x integration tests use. */
const OPTS = { scan: { enabled: false }, bundles: [{ path: "fixtures/sample-bundle", name: "sample-bundle" }] };

// --- module shape ------------------------------------------------------

describe("module shape (both plugin generations)", () => {
  test("default export is one object with id + setup (2.x) and id + server (1.x)", () => {
    // opencode 2.x rejects a function default ("Expected object at [\"default\"]").
    expect(typeof okfPlugin).toBe("object");
    expect(okfPlugin.id).toBe(PLUGIN_ID);
    expect(typeof okfPlugin.setup).toBe("function");
    // opencode 1.x readV1Plugin: a record carrying `id` and a `server` function, no `tui`.
    expect(typeof okfPlugin.server).toBe("function");
    expect("tui" in okfPlugin).toBe(false);
    // The 1.x entry stays the function the tests and existing integrations call.
    expect(okfPlugin.server).toBe(OkfPlugin);
  });

  test("the project-local dev wiring re-exports that same default", async () => {
    const src = await Bun.file(join(PROJECT, ".opencode/plugin/okf.ts")).text();
    expect(src).toContain('export { default } from "../../src/index.js"');
    expect(src).not.toContain("OkfPlugin as default");
    const mod = await import(join(PROJECT, ".opencode/plugin/okf.ts"));
    expect(mod.default).toBe(okfPlugin);
  });
});

// --- tool definition parity -------------------------------------------

describe("2.x tool definitions mirror the 1.x ones", () => {
  const v1 = buildTools(DEFAULT_CONFIG) as Record<string, any>;
  const v2 = buildV2Tools(DEFAULT_CONFIG, PROJECT) as Array<Record<string, any>>;
  const NAMES = ["okf_list", "okf_read", "okf_search", "okf_write", "okf_validate", "okf_unload", "okf_refs"];

  test("all seven tools, same order, same descriptions, direct calls (not code mode)", () => {
    expect(v2.map((t) => t.name)).toEqual(NAMES);
    for (const t of v2) {
      expect(t.description).toBe(v1[t.name]!.description);
      // Load-bearing: code mode would merge okf_read into one `execute` result and the
      // unload layer could not find it any more.
      expect(t.options).toEqual({ codemode: false });
      expect(typeof t.execute).toBe("function");
    }
  });

  test("JSON Schema args match what the 1.x zod shape describes", () => {
    const z = tool.schema;
    for (const t of v2) {
      const zod = z.toJSONSchema(z.object(v1[t.name]!.args)) as any;
      const mine = t.input as any;
      expect(Object.keys(mine.properties)).toEqual(Object.keys(zod.properties));
      for (const [name, prop] of Object.entries<any>(mine.properties)) {
        expect(prop.type).toBe(zod.properties[name]!.type);
        expect(prop.items?.type).toBe(zod.properties[name]!.items?.type);
        expect(prop.enum).toEqual(zod.properties[name]!.enum);
        // zod keeps `.describe()` text out of toJSONSchema; read it off the schema.
        expect(prop.description).toBe(v1[t.name]!.args[name]!.description);
      }
      expect(mine.required ?? []).toEqual(zod.required ?? []);
      expect(mine.additionalProperties).toBe(false);
    }
  });

  test("jsonArgs: required lists only non-optional args, enum + array render as expected", () => {
    const schema = jsonArgs({
      id: { type: "string", description: "id" },
      tags: { type: "string[]", optional: true, description: "tags" },
      mode: { type: "enum", enum: ["a", "b"], optional: true, description: "mode" },
    }) as any;
    expect(schema.required).toEqual(["id"]);
    expect(schema.properties.tags).toEqual({ type: "array", items: { type: "string" }, description: "tags" });
    expect(schema.properties.mode).toEqual({ type: "string", enum: ["a", "b"], description: "mode" });
    expect((jsonArgs({ x: { type: "boolean", optional: true, description: "x" } }) as any).required).toBeUndefined();
  });

  test("running a 2.x tool returns the same text as the 1.x tool", async () => {
    state.markStale();
    try {
      const hooks = await OkfPlugin({ directory: PROJECT } as any, OPTS);
      const tools = Object.fromEntries(
        buildV2Tools({ ...DEFAULT_CONFIG, ...OPTS } as any, PROJECT, state).map((t) => [t.name, t]),
      );
      const ctx1 = { sessionID: "s-v2", directory: PROJECT } as any;
      const ctx2 = { sessionID: "s-v2" } as any;

      const read = await tools.okf_read!.execute({ id: "tables/customers" }, ctx2);
      expect(read.content).toBe(String(await hooks.tool!.okf_read.execute({ id: "tables/customers" }, ctx1)));
      expect(read.content).toContain("customers");

      const search = await tools.okf_search!.execute({ query: "customer" }, ctx2);
      expect(search.content).toBe(String(await hooks.tool!.okf_search.execute({ query: "customer" }, ctx1)));
      expect(search.content!.length).toBeGreaterThan(0);

      // Failure paths surface the same message.
      const missing = await tools.okf_read!.execute({ id: "nope/missing" }, ctx2).catch((e: Error) => e.message);
      const missing1 = await hooks.tool!.okf_read.execute({ id: "nope/missing" }, ctx1).catch((e: Error) => e.message);
      expect(missing).toBe(missing1);

      // okf_unload records the manual unload on the instance the tools were built with.
      expect(state.isUnloaded("s-v2", "sample-bundle::tables/customers")).toBe(false);
      await tools.okf_unload!.execute({ id: "tables/customers" }, ctx2);
      expect(state.isUnloaded("s-v2", "sample-bundle::tables/customers")).toBe(true);
    } finally {
      // The 1.x path shares the module singleton across tests: leave it stale for the next file.
      state.markStale();
    }
  });
});

// --- setup() on a mock 2.x context -------------------------------------

/** The slice of the 2.x plugin context that setup() touches. */
function mockContext(directory: string) {
  const added: any[] = [];
  const sessionHooks: Record<string, (event: any) => unknown> = {};
  const toolHooks: Record<string, (event: any) => unknown> = {};
  const registration = async () => ({ dispose: async () => {} });
  const ctx = {
    app: { name: "test", version: "0", channel: "test" },
    location: { directory, project: { id: "p", directory, canonical: directory } },
    options: {} as Record<string, unknown>,
    tool: {
      transform: async (cb: (editor: any) => void) => {
        cb({ add: (t: any) => added.push(t) });
        return registration();
      },
      hook: async (name: string, cb: (event: any) => unknown) => {
        toolHooks[name] = cb;
        return registration();
      },
    },
    session: {
      hook: async (name: string, cb: (event: any) => unknown) => {
        sessionHooks[name] = cb;
        return registration();
      },
    },
  };
  return { ctx, added, sessionHooks, toolHooks };
}

describe("setup() on an opencode 2.x context", () => {
  test("registers the 7 tools and the session.context hook; the hook injects the manifest", async () => {
    const m = mockContext(PROJECT);
    m.ctx.options = OPTS;
    await setup(m.ctx as any);
    expect(m.added.map((t) => t.name)).toEqual([
      "okf_list", "okf_read", "okf_search", "okf_write", "okf_validate", "okf_unload", "okf_refs",
    ]);
    expect(typeof m.sessionHooks.context).toBe("function");
    expect(m.toolHooks["execute.after"]).toBeUndefined(); // debug is off

    const event = {
      sessionID: "ses_1",
      system: [{ type: "text", text: "You are..." }],
      messages: [{ id: "u1", role: "user", content: [{ type: "text", text: "hi" }] }],
    };
    await m.sessionHooks.context!(event);
    expect(event.system.length).toBe(2);
    expect(event.system[1]!.text).toContain("sample-bundle");
    expect(event.system[1]!.text).toContain(`opencode-okf-context v${PLUGIN_VERSION}`);

    // A registered tool runs against the bundles discovered for this location.
    const read = m.added.find((t) => t.name === "okf_read")!;
    const out = await read.execute({ id: "tables/orders" }, { sessionID: "ses_1" });
    expect(out.content).toContain("orders");
  });

  test("enabled:false registers nothing", async () => {
    const m = mockContext(PROJECT);
    m.ctx.options = { ...OPTS, enabled: false };
    await setup(m.ctx as any);
    expect(m.added).toEqual([]);
    expect(m.sessionHooks).toEqual({});
  });

  test("the debug tool hook logs okf_* result sizes only", async () => {
    const m = mockContext(PROJECT);
    m.ctx.options = { ...OPTS, debug: true };
    await setup(m.ctx as any);
    const lines: string[] = [];
    const orig = console.error;
    console.error = (line: string) => lines.push(String(line));
    try {
      m.toolHooks["execute.after"]!({ tool: "okf_read", status: "completed", result: { content: "abcdef" } });
      m.toolHooks["execute.after"]!({ tool: "read", status: "completed", result: { content: "zzz" } });
      m.toolHooks["execute.after"]!({ tool: "okf_read", status: "error", error: { message: "x" } });
    } finally {
      console.error = orig;
    }
    expect(lines).toEqual(["[opencode-okf] okf_read -> 6 chars", "[opencode-okf] okf_read -> 0 chars"]);
  });
});

// --- message rewrite ---------------------------------------------------

function makeBundle(name: string, ids: string[]): Bundle {
  const concepts = new Map<string, Concept>();
  for (const id of ids) {
    concepts.set(id, {
      id, path: `/x/${id}.md`, relPath: `${id}.md`, frontmatter: { type: "T" },
      body: "body", type: "T", title: id, description: `desc ${id}`, tags: undefined,
    });
  }
  return { name, root: "/x", concepts, indexDirs: new Set(["."]), hasLog: true, origin: "config" };
}
const BUNDLES = [makeBundle("b", ["tables/customers", "tables/orders"])];
const UNLOAD_SOON = {
  ...DEFAULT_CONFIG,
  nudge: { ...DEFAULT_CONFIG.nudge, enabled: false },
  unload: { ...DEFAULT_CONFIG.unload, afterTurns: 1, keepRecent: 1 },
};

let seq = 0;
const user = (text = "q"): V2Message => ({ id: `u${++seq}`, role: "user", content: [{ type: "text", text }] });
const text = (value: string): V2Part => ({ type: "text", text: value });

/** An assistant tool-call part plus the tool message carrying its result. */
function exchange(name: string, input: Record<string, unknown>, value: string): V2Message[] {
  const id = `c${++seq}`;
  return [
    {
      id: `a${++seq}`,
      role: "assistant",
      content: [
        { type: "reasoning", text: "let me look", providerMetadata: { deepseek: { reasoningField: "reasoning_content" } } },
        { type: "tool-call", id, name, input, providerExecuted: false },
      ],
    },
    { role: "tool", content: [{ type: "tool-result", id, name, result: { type: "text", value }, providerExecuted: false }] },
  ];
}
const readX = (id: string, value = "FULL-" + id) => exchange("okf_read", { id, bundle: "b" }, value);
const valueOf = (m: V2Message) =>
  ((m.content as V2Part[]).find((p) => p.type === "tool-result")!.result as { value: string }).value;

/** Freeze a message tree so an in-place write throws (modules are strict mode). */
function deepFreeze<T>(x: T): T {
  if (x && typeof x === "object" && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x as object)) deepFreeze(v);
  }
  return x;
}

describe("rewriteV2Messages (outbound-only)", () => {
  test("auto-unloads an aged okf_read result into a placeholder and leaves the recent one", () => {
    const st = new PluginState();
    const long = "X".repeat(400);
    const messages = [
      user(),                                  // turn 1
      ...readX("tables/customers", long),      // aged out by turn 3
      user(),                                  // turn 2
      ...readX("tables/orders", long),         // keepRecent: kept
      user(),                                  // turn 3
    ];
    const { messages: out, counts } = rewriteV2Messages(messages, UNLOAD_SOON, BUNDLES, "s1", st);
    expect(counts.unloaded).toBe(1);
    expect(valueOf(out[2]!)).toContain('[OKF] concept "tables/customers" auto-unloaded');
    expect(valueOf(out[2]!)).toContain('okf_read(id: "tables/customers", bundle: "b")');
    expect(valueOf(out[2]!).length).toBeLessThan(long.length);
    expect(valueOf(out[5]!)).toBe(long);
    // History on "disk" is untouched: the input array still holds the full text.
    expect(valueOf(messages[2]!)).toBe(long);
  });

  test("never mutates what opencode handed over, and untouched messages keep their identity", () => {
    const st = new PluginState();
    const long = "X".repeat(400);
    const other = exchange("read", { path: "a.ts" }, long);          // not an okf tool
    // 0 user · 1-2 okf_read customers (ages out) · 3-4 read · 5-6 okf_read orders (recent) · 7 user
    const messages = deepFreeze([user(), ...readX("tables/customers", long), ...other, ...readX("tables/orders", long), user()]);
    const { messages: out } = rewriteV2Messages(messages, UNLOAD_SOON, BUNDLES, "s1", st);
    expect(valueOf(out[2]!)).toContain("auto-unloaded");
    expect(valueOf(out[4]!)).toBe(long);                              // other tool: untouched
    expect(valueOf(out[6]!)).toBe(long);                               // recent read: kept
    // Same objects back for everything that did not change.
    for (const i of [0, 1, 3, 4, 5, 6, 7]) expect(out[i]).toBe(messages[i]);
    expect(out[2]).not.toBe(messages[2]);
    // Everything but the result survives the rebuild.
    const part = (out[2]!.content as V2Part[])[0]!;
    expect(part.providerExecuted).toBe(false);
    expect(part.id).toBe((messages[2]!.content as V2Part[])[0]!.id);
  });

  test("dedups repeated reads of one concept and repeated searches", () => {
    const st = new PluginState();
    const messages = [
      user(),                                                            // 0
      ...exchange("okf_read", { id: "tables/customers", bundle: "b" }, "OLD"),      // 1-2
      ...exchange("okf_search", { query: "Customer  Churn" }, "SEARCH-1"),         // 3-4
      user(),                                                            // 5
      ...exchange("okf_read", { id: "tables/customers", bundle: "b" }, "NEW"),      // 6-7
      ...exchange("okf_search", { query: "customer churn" }, "SEARCH-2"),          // 8-9
    ];
    const { messages: out, counts } = rewriteV2Messages(messages, UNLOAD_SOON, BUNDLES, "s1", st);
    expect(counts.deduped).toBe(2); // earlier read + earlier search (same normalized query)
    expect(valueOf(out[2]!)).toContain('earlier read of "tables/customers" deduplicated');
    expect(valueOf(out[4]!)).toContain('earlier okf_search for "customer churn" deduplicated');
    expect(valueOf(out[7]!)).toBe("NEW");
    expect(valueOf(out[9]!)).toBe("SEARCH-2");
  });

  test("an aged search result is released; the latest search always stays", () => {
    const st = new PluginState();
    const messages = [
      user(),
      ...exchange("okf_search", { query: "alpha" }, "S1"),
      user(),
      ...exchange("okf_search", { query: "beta" }, "S2"),
      user(),
    ];
    const { messages: out, counts } = rewriteV2Messages(messages, UNLOAD_SOON, BUNDLES, "s1", st);
    expect(counts.unloaded).toBe(1);
    expect(valueOf(out[2]!)).toContain('search results for "alpha" released');
    expect(valueOf(out[5]!)).toBe("S2");
  });

  test("a manual unload (tracked on a per-location state) replaces the output even when recent", () => {
    const stA = new PluginState();
    const stB = new PluginState(); // another project directory in the same 2.x server
    stA.unload("s1", "b::tables/customers");
    const messages = deepFreeze([user(), ...readX("tables/customers"), user()]);
    const a = rewriteV2Messages(messages, UNLOAD_SOON, BUNDLES, "s1", stA).messages;
    const b = rewriteV2Messages(messages, UNLOAD_SOON, BUNDLES, "s1", stB).messages;
    expect(valueOf(a[2]!)).toContain("auto-unloaded");
    expect(valueOf(b[2]!)).toBe("FULL-tables/customers"); // B's session never unloaded it
  });

  test("a batch read is released as one unit listing every concept", () => {
    const st = new PluginState();
    const messages = [
      user(),                                                            // 0
      ...exchange("okf_read", { ids: ["tables/customers", "tables/orders"], bundle: "b" }, "BATCH"), // 1-2
      user(),                                                            // 3
      ...readX("tables/orders"),                                         // 4-5 (recent; different key)
      user(),                                                            // 6
    ];
    const { messages: out, counts } = rewriteV2Messages(messages, UNLOAD_SOON, BUNDLES, "s1", st);
    expect(counts.unloaded).toBe(1);
    expect(valueOf(out[2]!)).toContain("batch of 2 concepts auto-unloaded");
    expect(valueOf(out[2]!)).toContain('okf_read(ids: ["tables/customers"], bundle: "b")');
    expect(valueOf(out[2]!)).toContain('okf_read(ids: ["tables/orders"], bundle: "b")');
    expect(valueOf(out[5]!)).toBe("FULL-tables/orders");
  });

  test("error, still-running and non-text results are left alone", () => {
    const st = new PluginState();
    const mk = (result: unknown, running?: true): V2Message[] => {
      const id = `c${++seq}`;
      return [
        { role: "assistant", content: [{ type: "tool-call", id, name: "okf_read", input: { id: "tables/customers" } }] },
        { role: "tool", content: [{ type: "tool-result", id, name: "okf_read", result, ...(running ? { running } : {}) }] },
      ];
    };
    const messages = [
      user(),
      ...mk({ type: "error", value: "Concept not found" }),
      ...mk({ type: "text", value: "PARTIAL" }, true),
      ...mk({ type: "json", value: { a: 1 } }),
      user(),
    ];
    const { messages: out, counts } = rewriteV2Messages(deepFreeze(messages), UNLOAD_SOON, BUNDLES, "s1", st);
    expect(counts).toEqual({ deduped: 0, unloaded: 0, nudged: false });
    expect(out[2]).toBe(messages[2]);
    expect(out[4]).toBe(messages[4]);
    expect(out[6]).toBe(messages[6]);
  });

  test("nudges by appending to the last user message's text, leaving the original part untouched", () => {
    const cfg = { ...UNLOAD_SOON, nudge: { ...DEFAULT_CONFIG.nudge, enabled: true, threshold: 100, frequency: 1 } };
    const st = new PluginState();
    const long = "X".repeat(400);
    const messages = deepFreeze([user(), ...readX("tables/orders", long), user("second question")]);
    const { messages: out, counts } = rewriteV2Messages(messages, cfg, BUNDLES, "s1", st);
    expect(counts.nudged).toBe(true);
    const last = out[3]!;
    expect(last).not.toBe(messages[3]);
    const parts = last.content as V2Part[];
    expect(parts.length).toBe(1);                                       // appended to the existing text part
    expect(parts[0]).not.toBe((messages[3]!.content as V2Part[])[0]);
    expect(parts[0]!.text).toMatch(/^second question\n\n%%okf-nudge%%\n\(okf\) .*okf_unload/);
    expect((messages[3]!.content as V2Part[])[0]!.text).toBe("second question");
    // Throttled: a second pass over the same history adds no second nudge.
    const again = rewriteV2Messages(out, cfg, BUNDLES, "s1", st);
    expect(again.counts.nudged).toBe(false);
    expect(String((again.messages[3]!.content as V2Part[])[0]!.text).split("%%okf-nudge%%").length).toBe(2);
  });

  test("a user message whose content is a plain string is split into a text part only when nudged", () => {
    const cfg = { ...UNLOAD_SOON, nudge: { ...DEFAULT_CONFIG.nudge, enabled: true, threshold: 100, frequency: 1 } };
    const st = new PluginState();
    const long = "X".repeat(400);
    const plain = deepFreeze([{ role: "user", content: "hello" }]) as unknown as V2Message[];
    const untouched = rewriteV2Messages(plain, cfg, BUNDLES, "s1", st).messages;
    expect(untouched[0]).toBe(plain[0]);
    const messages = deepFreeze([plain[0]!, ...readX("tables/orders", long), { role: "user", content: "next" }]) as V2Message[];
    const out = rewriteV2Messages(messages, cfg, BUNDLES, "s1", st).messages;
    const parts = out[3]!.content as V2Part[];
    expect(parts.length).toBe(1);
    expect(parts[0]!.text).toMatch(/^next\n\n%%okf-nudge%%/);
    expect(messages[3]!.content).toBe("next");
  });

  test("tool results nested in an assistant message are found too", () => {
    const st = new PluginState();
    const messages: V2Message[] = [
      user(),
      { role: "assistant", content: [{ type: "tool-call", id: "c9", name: "okf_read", input: { id: "tables/customers", bundle: "b" } }, { type: "tool-result", id: "c9", name: "okf_read", result: { type: "text", value: "INLINE" } }] },
      user(),
    ];
    // keepRecent would protect the only read, so release it explicitly.
    st.unload("s1", "b::tables/customers");
    const { messages: out, counts } = rewriteV2Messages(messages, UNLOAD_SOON, BUNDLES, "s1", st);
    expect(counts.unloaded).toBe(1);
    expect(valueOf(out[1]!)).toContain('[OKF] concept "tables/customers" auto-unloaded');
    // The sibling tool-call part is kept as is.
    expect((out[1]!.content as V2Part[])[0]).toBe((messages[1]!.content as V2Part[])[0]);
  });
});

describe("transformV2Context", () => {
  test("appends the manifest and rewrites messages in place on the event", () => {
    const cfg = { ...DEFAULT_CONFIG, disclosure: { ...DEFAULT_CONFIG.disclosure, maxManifestChars: 2000 } };
    const st = new PluginState();
    const event: V2ContextEvent = {
      sessionID: "s9",
      system: [{ type: "text", text: "base" }],
      messages: [user()],
    };
    transformV2Context(event, cfg, BUNDLES, st);
    expect(event.system.map((p) => p.type)).toEqual(["text", "text"]);
    expect(event.system[1]!.text).toContain("## b (2 concepts, has log)");
    expect(event.system[1]!.text).toContain("okf_list");
  });

  test("the 2.x entry delivers the INLINED INDEX in the system part, and honors inlineIndex:false", () => {
    const run = (over: Partial<typeof DEFAULT_CONFIG.disclosure>) => {
      const cfg = { ...DEFAULT_CONFIG, disclosure: { ...DEFAULT_CONFIG.disclosure, ...over } };
      const event: V2ContextEvent = { sessionID: "s9", system: [], messages: [user()] };
      transformV2Context(event, cfg, BUNDLES, new PluginState());
      return event.system.map((p) => (p as { text?: string }).text ?? "").join("\n");
    };
    // Same content the 1.x hook and the DSH section ship — pinned so no adapter can
    // silently regress to a counts-only header.
    const inline = run({});
    expect(inline).toContain("- tables/customers [T] — desc tables/customers");
    expect(inline).toContain("- tables/orders [T] — desc tables/orders");
    expect(inline).not.toContain("Start: okf_list");
    expect(inline.length).toBeLessThanOrEqual(DEFAULT_CONFIG.disclosure.maxManifestChars);
    const counts = run({ inlineIndex: false });
    expect(counts).toContain('Start: okf_list(bundle: "b")');
    expect(counts).not.toContain("- tables/customers [T]");
    const capped = run({ maxIndexConcepts: 1 });
    expect(capped).toContain("- tables/customers [T] — desc tables/customers");
    expect(capped).toContain('+1 more concepts → okf_list(bundle: "b")');
    expect(capped).not.toContain("- tables/orders [T]");
  });

  test("no bundles: nothing is appended and the message array is left as is", () => {
    const event = { sessionID: "s9", system: [], messages: [user()] };
    const before = event.messages;
    expect(transformV2Context(event, DEFAULT_CONFIG, [], new PluginState())).toEqual({ deduped: 0, unloaded: 0, nudged: false });
    expect(event.system).toEqual([]);
    expect(event.messages).toBe(before);
  });

  test("injectManifest:false leaves the system prompt alone", () => {
    const cfg = { ...DEFAULT_CONFIG, disclosure: { ...DEFAULT_CONFIG.disclosure, injectManifest: false } };
    const event = { sessionID: "s9", system: [{ type: "text" as const, text: "base" }], messages: [user()] };
    transformV2Context(event, cfg, BUNDLES, new PluginState());
    expect(event.system.length).toBe(1);
  });
});
