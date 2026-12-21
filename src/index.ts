/**
 * opencode-okf plugin entry point.
 *
 * Wires together:
 *   - discovery (scan + config bundles) -> cached in a PluginState
 *   - 7 tools (okf_list/read/search/write/validate/unload/refs)
 *   - L0 manifest injection into the system prompt
 *   - outbound unload + dedup + nudge (messages on their way to the LLM only)
 *   - tool completion -> debug logging
 *
 * One runtime serves two opencode plugin generations (see the default export below):
 *   - opencode 1.x: `OkfPlugin(input, options)` returns a Hooks object
 *     (`tool`, `experimental.chat.system.transform`, `experimental.chat.messages.transform`).
 *   - opencode 2.x: `setup(ctx)` registers the same behavior imperatively
 *     (`ctx.tool.transform`, `ctx.session.hook("context")`), through the adapter in v2.ts.
 */
import { resolve } from "node:path";
import type { Plugin, Hooks, PluginInput } from "@opencode-ai/plugin";
import type { Plugin as V2Plugin } from "@opencode/plugin/promise/plugin";
import type { ToolHooks } from "@opencode/plugin/promise/tool";
import { loadConfig, type OkfConfig } from "./config.js";
import { discoverBundles } from "./discovery.js";
import { renderManifest } from "./indexing.js";
import { buildTools, buildV2Tools } from "./tools.js";
import { transformOutbound, type TransformCounts } from "./messages.js";
import { transformV2Context, type V2ContextEvent } from "./v2.js";
import { remoteBundleEntries, setSyncDebug, syncRemotes, syncWarnLine } from "./sync.js";
import { PluginState, state } from "./state.js";
import type { Bundle } from "./types.js";

export const PLUGIN_ID = "opencode-okf-context";

/**
 * Everything bound to one project directory + config + state: the handlers behind the
 * 1.x hooks and the 2.x registrations.
 */
function createRuntime(directory: string, cfg: OkfConfig, st: PluginState) {
  // Discovery loader: discovers bundles (remote-synced + scan + configured) and caches them.
  async function discover(): Promise<Bundle[]> {
    if (!cfg.enabled) {
      st.setBundles([]);
      return [];
    }
    const configured: Array<{ path: string; name?: string; origin?: "config" | "remote" }> =
      cfg.bundles.map((b) => ({
        path: resolve(directory, b.path),
        name: b.name,
      }));
    // Remote knowledge sources: sync (clone/update, network failures degrade to the
    // shared cache) and register the bundle roots found inside the checkout.
    if (cfg.remotes.length > 0) {
      const results = await syncRemotes(cfg.remotes, "always", undefined, directory);
      for (const r of results) {
        if (r.status === "cached" || r.status === "failed") {
          // eslint-disable-next-line no-console
          console.error(syncWarnLine(r));
        }
      }
      configured.push(...(await remoteBundleEntries(results)));
    }
    const bundles = await discoverBundles({
      projectRoot: directory,
      scan: cfg.scan.enabled,
      maxDepth: cfg.scan.maxDepth,
      configured,
    });
    st.setBundles(bundles);
    return bundles;
  }
  // Register the loader so any hook/tool can trigger lazy discovery via the state.
  st.setLoader(discover);

  /** Load bundles; re-discover if a concurrent okf_write marked the cache stale meanwhile. */
  async function loadBundles(): Promise<Bundle[]> {
    const bundles = await st.ensureLoaded();
    if (bundles.length === 0 || st.isLoaded) return bundles;
    return st.ensureLoaded();
  }

  function logTransform(result: TransformCounts): void {
    if (cfg.debug && (result.deduped || result.unloaded || result.nudged)) {
      // eslint-disable-next-line no-console
      console.error(
        `[opencode-okf] deduped=${result.deduped} unloaded=${result.unloaded} nudged=${result.nudged}`,
      );
    }
  }

  /** L0 manifest, appended to the system prompt (1.x: `experimental.chat.system.transform`). */
  async function onSystemTransform(_input: unknown, output: { system: string[] }): Promise<void> {
    const bundles = await loadBundles();
    if (bundles.length === 0) return;
    output.system.push(renderManifest(bundles, cfg.disclosure.maxManifestChars));
  }

  /** Outbound unload/dedup/nudge on the 1.x message array, in place. */
  async function onMessagesTransform(
    _input: unknown,
    output: Parameters<NonNullable<Hooks["experimental.chat.messages.transform"]>>[1],
  ): Promise<void> {
    const bundles = await loadBundles();
    if (bundles.length === 0) return;
    // messages.transform has no sessionID in its input signature; derive from parts.
    const sessionID = deriveSessionID(output.messages);
    if (!sessionID) return;
    logTransform(transformOutbound({ messages: output.messages }, cfg, st.getBundles(), sessionID, st));
  }

  /** One opencode 2.x `session.context` event: manifest + outbound rewrite (both in place on `event`). */
  async function onContext(event: V2ContextEvent): Promise<void> {
    const bundles = await loadBundles();
    if (bundles.length === 0) return;
    logTransform(transformV2Context(event, cfg, st.getBundles(), st));
  }

  /** opencode 2.x `tool.execute.after`: chars an okf_* tool returned (debug only). */
  function onToolAfter(event: ToolHooks["execute.after"]): void {
    if (!event.tool.startsWith("okf_")) return;
    const chars = event.status === "completed" ? resultChars(event.result) : 0;
    // eslint-disable-next-line no-console
    console.error(`[opencode-okf] ${event.tool} -> ${chars} chars`);
  }

  return { st, onSystemTransform, onMessagesTransform, onContext, onToolAfter };
}

/** Text characters a 2.x tool result carries back to the model. */
function resultChars(result: { content?: string | ReadonlyArray<{ type: string; text?: string }> }): number {
  if (typeof result.content === "string") return result.content.length;
  if (Array.isArray(result.content)) {
    return result.content.reduce((n, c) => n + (c.type === "text" ? (c.text?.length ?? 0) : 0), 0);
  }
  return 0;
}

/** Best-effort session id extraction from the transformed messages (parts carry sessionID). */
function deriveSessionID(
  messages: Array<{ parts: Array<{ sessionID?: string }> }>,
): string | undefined {
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.sessionID) return p.sessionID;
    }
  }
  return undefined;
}

/** opencode 1.x entry: a plugin function that returns a Hooks object. */
export const OkfPlugin: Plugin = async (input: PluginInput, options = {}) => {
  const cfg = await loadConfig(input.directory, options);
  // debug: true also mirrors every sync.log line to stderr.
  setSyncDebug(cfg.debug);
  // 1.x runs one plugin instance per project: the module singleton is this project's state
  // (tests also invalidate it through state.markStale()).
  const rt = createRuntime(input.directory, cfg, state);

  const hooks: Hooks = {};
  if (cfg.enabled) hooks.tool = buildTools(cfg, rt.st);
  if (cfg.enabled && cfg.disclosure.injectManifest) {
    hooks["experimental.chat.system.transform"] = rt.onSystemTransform;
  }
  if (cfg.enabled) {
    hooks["experimental.chat.messages.transform"] = rt.onMessagesTransform;
  }
  if (cfg.enabled && cfg.debug) {
    hooks["tool.execute.after"] = async (toolInput, output) => {
      if (toolInput.tool && toolInput.tool.startsWith("okf_")) {
        // eslint-disable-next-line no-console
        console.error(`[opencode-okf] ${toolInput.tool} -> ${output.output.length} chars`);
      }
    };
  }
  return hooks;
};

/**
 * opencode 2.x entry: `{ id, setup(ctx) }`. Hooks are registered on the context; anything
 * `setup` returns other than a cleanup function is ignored (a 1.x Hooks object included).
 */
export const setup: V2Plugin["setup"] = async (ctx) => {
  const directory = ctx.location.directory;
  const cfg = await loadConfig(directory, ctx.options);
  // debug: true also mirrors every sync.log line to stderr.
  setSyncDebug(cfg.debug);
  if (!cfg.enabled) return;
  // One 2.x server can host several project directories and setup runs once per
  // directory: each gets its own state (bundle cache + per-session unload sets).
  const rt = createRuntime(directory, cfg, new PluginState());
  await ctx.tool.transform((editor) => {
    for (const t of buildV2Tools(cfg, directory, rt.st)) editor.add(t);
  });
  await ctx.session.hook("context", rt.onContext);
  if (cfg.debug) await ctx.tool.hook("execute.after", rt.onToolAfter);
};

/**
 * The module default export.
 *
 * opencode 2.x requires an object with `id` + `setup` (a function is rejected with
 * "Expected object"); opencode 1.x accepts an object with `id` + `server` and ignores the
 * rest. One object serves both generations, so a single published build loads everywhere.
 */
const okfPlugin = { id: PLUGIN_ID, setup, server: OkfPlugin };

export default okfPlugin;
