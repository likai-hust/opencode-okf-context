/**
 * dsh-plugin-okf-context — the DSH (DeepSeek Harness) host adapter of the OKF knowledge-access
 * plugin: the same 7 tools, the same L0 manifest and the same unload/dedup/nudge logic
 * as the opencode hosts (index.ts), bound to DSH's Cordis plugin surface.
 *
 * Module shape (what `dsh` loads through a bundle's cordis.patch.yml row): named exports
 * `name`, `inject`, `Config`, `apply(ctx, config)`.
 *
 * What differs from the opencode hosts — DSH has no outbound-only hook:
 *   - unload = surface shadowing (surface.ts): at every `agent/pre-step` the shared pass
 *     runs on a view of the session surface; each release appends a replacement
 *     `tool/result` event. The original rows are never edited, but the shadowing is
 *     durable — it survives a resume — so results that are already placeholders are
 *     skipped for good.
 *   - the soft nudge enters the step as a plugin-sourced user message appended to the
 *     admitted batch (DSH requires model-visible content to be logged).
 *   - tools are registered once per boot and dispatch on the calling agent's working
 *     directory: one runtime per directory, like the per-directory state under opencode 2.x.
 *
 * Config: ~/.agents/okf.jsonc (shared cross-agent layer) → $DSH_HOME/okf.jsonc →
 * <cwd>/.agents/okf.jsonc → <cwd>/.dsh/okf.jsonc → the plugin row's `config`
 * (same schema as the opencode plugin; deep-merged; see config.ts).
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import {
  defineTool,
  type ParameterPropertySpec,
  type ParameterSchemaSpec,
  type ToolDefinition,
  type ToolRunContext,
} from "@deepseek-ai/dsh-tools";
import {
  createUserMessage,
  freezeMessage,
  type ContentBlock,
  type ContextSnapshotSection,
  type Message,
  type UserMessage,
} from "@deepseek-ai/dsh-llm";
import { SessionSeq, type Session, type SessionLogOffset } from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-system-prompt";
import {
  loadConfigFromPaths,
  sharedHomeConfigPaths,
  DEFAULT_CONFIG,
  type OkfConfig,
} from "../config.js";
import { renderManifest } from "../indexing.js";
import { createOkfRuntime, type OkfRuntime } from "../runtime.js";
import { setSyncDebug } from "../sync.js";
import { PluginState } from "../state.js";
import { buildToolSpecs, type ArgSpec, type ToolSpec } from "../tools.js";
import type { Bundle } from "../types.js";
import {
  applyReleases,
  buildSessionView,
  NUDGE_TAG,
  planStep,
  type ReplaceIntent,
  type SurfaceAppender,
  type SurfaceEventLike,
} from "./surface.js";

// Since DSH 0.4.0 (v0.4.0-alpha.3), LLM map entries are declared on the /types entry
// point instead of the package root — merging against the root still type-checks but can
// silently drop entries depending on file load order.
import type {} from "@deepseek-ai/dsh-llm/types";

declare module "@deepseek-ai/dsh-llm/types" {
  interface MessageSourceMap {
    /** Soft nudge injected by dsh-plugin-okf-context (a logged, plugin-sourced context message). */
    "okf-context": {
      kind: "okf-context";
      form?: "snapshot";
      sections?: readonly ContextSnapshotSection[];
    };
  }
}

/** Cordis plugin name and the id of its row in a profile's patch list. */
export const PLUGIN_NAME = "okf-context";
export const name = PLUGIN_NAME;
/** Services the plugin binds to: tool registry, system-prompt sections, agent events. */
export const inject = ["tools", "systemPrompt", "agents"];
/**
 * The row `config` is the top okf.jsonc layer (any OKF config keys), so a profile can
 * carry inline overrides; the files under $DSH_HOME and <cwd>/.dsh hold the rest.
 */
export const Config = z.dict(z.any());

/** DSH's home directory: $DSH_HOME, else ~/.dsh (same resolution as the harness). */
export function dshHome(): string {
  return process.env.DSH_HOME || join(homedir(), ".dsh");
}

/** Candidate okf.jsonc layers for one working directory, in load order (low → high). */
export function dshConfigPaths(cwd: string): string[] {
  const home = dshHome();
  return [
    // The shared cross-agent layer — the same files the opencode edition and the CLI
    // read, so one .agents config configures every host. Host layers override it.
    ...sharedHomeConfigPaths(),
    join(home, "okf.jsonc"),
    join(home, "okf.json"),
    join(cwd, ".agents", "okf.jsonc"),
    join(cwd, ".agents", "okf.json"),
    join(cwd, ".dsh", "okf.jsonc"),
    join(cwd, ".dsh", "okf.json"),
  ];
}

/** Render the neutral argument declarations in DSH's per-property parameter DSL. */
export function toParameterSpec(args: Record<string, ArgSpec>): ParameterSchemaSpec {
  const out: Record<string, ParameterPropertySpec> = {};
  for (const [key, a] of Object.entries(args)) {
    const base = { description: a.description, ...(a.optional ? {} : { required: true as const }) };
    switch (a.type) {
      case "number":
        out[key] = { type: "number", ...base };
        break;
      case "boolean":
        out[key] = { type: "boolean", ...base };
        break;
      case "string[]":
        out[key] = { type: "array", items: { type: "string" }, ...base };
        break;
      case "enum":
        out[key] = { type: "string", enum: a.enum ?? [], ...base };
        break;
      default:
        out[key] = { type: "string", ...base };
    }
  }
  return out;
}

/** One working directory's config + state + discovery, plus its tool specs. */
interface HostRuntime extends OkfRuntime {
  specs: ToolSpec[];
}

function isHumanPrompt(message: { source?: { kind?: string } } | undefined): boolean {
  // Injected contexts (agent.inject, other plugins' snapshots) carry a producer kind;
  // only a human prompt (or an unknown shape) counts as a user turn.
  const kind = message?.source?.kind;
  return kind === undefined || kind === "user";
}

/**
 * The events the unload pass needs: every `tool/call` in the log (name + arguments —
 * log-only, never on the surface) plus the events currently on the surface, in log order.
 */
async function surfaceEvents(session: Session): Promise<SurfaceEventLike[]> {
  const nodes = session.surface.nodes;
  if (nodes.length === 0) return [];
  const end = (Number(nodes[nodes.length - 1]) + 1) as SessionLogOffset;
  const events = await session.readEvents(undefined, end);
  const onSurface = new Set<number>(nodes.map(Number));
  const out: SurfaceEventLike[] = [];
  for (const ev of events) {
    const seq = Number(ev.seq);
    if (ev.type === "tool/call" || onSurface.has(seq)) out.push({ seq, type: ev.type, data: ev.data });
  }
  return out;
}

/** Bind the store's `append` to the structural writer the pure planner uses. */
function appenderFor(session: Session): SurfaceAppender {
  return {
    append: (type, data, options: ReplaceIntent) =>
      session.append(type, data as never, {
        surfaceOp: {
          op: "replace",
          startSeq: options.surfaceOp.startSeq as SessionSeq,
          endSeq: options.surfaceOp.endSeq as SessionSeq,
        },
        sourceEventSeqs: options.sourceEventSeqs.map((s) => s as SessionSeq),
      } as never),
  };
}

/** The nudge as DSH wants injected context: a frozen, plugin-sourced user message. */
function nudgeMessage(text: string): UserMessage {
  return createUserMessage({
    content: [{ type: "text", text: `<system-reminder>\n${NUDGE_TAG}\n${text}\n</system-reminder>` }],
    source: { kind: PLUGIN_NAME, form: "snapshot", sections: [{ name: `${PLUGIN_NAME}/nudge`, text }] },
  });
}

function manifestText(cfg: OkfConfig, bundles: Bundle[]): string {
  if (!cfg.enabled || !cfg.disclosure.injectManifest || bundles.length === 0) return "";
  return renderManifest(bundles, cfg.disclosure.maxManifestChars);
}

/**
 * One okf_* tool as DSH defines it: the neutral spec's wording in DSH's parameter DSL,
 * a string output rendered as one text block, and the host-supplied execute. At run
 * time `defineTool` only compiles the DSL and wraps `execute`; the loose call skips its
 * type-level `InferArgs` recursion, which does not terminate for a dynamic schema.
 */
const defineToolLoose = defineTool as unknown as (options: unknown) => ToolDefinition;

function defineOkfTool(
  spec: ToolSpec,
  execute: (args: unknown, exec: ToolRunContext) => Promise<string>,
): ToolDefinition {
  const render = (_args: unknown, value: string): ContentBlock[] => [{ type: "text", text: value }];
  return defineToolLoose({
    name: spec.name,
    description: spec.description,
    parameters: toParameterSpec(spec.args),
    output: { schema: { type: "string" as const }, render },
    execute,
  });
}

/**
 * Register the tools, the manifest section and the agent listeners. Safe to await:
 * Cordis calls `apply` once the injected services exist.
 */
export async function apply(ctx: Context, config: Record<string, unknown> = {}): Promise<void> {
  // One runtime per working directory; the promise coalesces concurrent first loads.
  const resolved = new Map<string, HostRuntime>();
  const loading = new Map<string, Promise<HostRuntime>>();

  function runtimeFor(cwd: string): Promise<HostRuntime> {
    const key = resolve(cwd);
    const ready = resolved.get(key);
    if (ready) return Promise.resolve(ready);
    let p = loading.get(key);
    if (!p) {
      p = (async () => {
        const cfg = await loadConfigFromPaths(dshConfigPaths(key), config);
        // debug: true also mirrors every sync.log line to stderr.
        setSyncDebug(cfg.debug);
        const st = new PluginState();
        const rt: HostRuntime = {
          ...createOkfRuntime(key, cfg, st, "dsh-plugin-okf-context"),
          specs: buildToolSpecs(cfg, st),
        };
        resolved.set(key, rt);
        return rt;
      })();
      loading.set(key, p);
      // A failed first load (e.g. unreadable config) must not poison the directory.
      p.catch(() => loading.delete(key));
    }
    return p;
  }

  function cwdOf(agent: { session: Session } | undefined): string {
    const cwd = agent?.session.header.cwd;
    return cwd ? resolve(cwd) : process.cwd();
  }

  // Tools: names/descriptions/parameters are static (the wording contract lives in
  // tools.ts); execution dispatches to the calling agent's directory runtime.
  for (const spec of buildToolSpecs(DEFAULT_CONFIG, new PluginState())) {
    ctx.tools.register(
      defineOkfTool(spec, async (args, exec) => {
        const agent = exec.agent;
        const rt = await runtimeFor(cwdOf(agent));
        if (!rt.cfg.enabled) {
          return "OKF knowledge access is disabled for this directory (enabled: false in okf.jsonc).";
        }
        const run = rt.specs.find((s) => s.name === spec.name) ?? spec;
        const out = await run.run((args ?? {}) as never, {
          sessionID: agent ? String(agent.id) : "no-agent",
          directory: rt.directory,
        });
        rt.log(`${spec.name} -> ${out.length} chars`);
        return out;
      }),
    );
  }

  // L0 manifest: re-read at every prompt assembly from the directory's loaded bundles.
  ctx.systemPrompt.section({
    name: `${PLUGIN_NAME}/manifest`,
    order: 3200,
    interpolate: false,
    text: (assemble) => {
      const cwd = assemble.session?.header.cwd;
      const rt = cwd ? resolved.get(resolve(cwd)) : undefined;
      return rt ? manifestText(rt.cfg, rt.st.getBundles()) : "";
    },
  });

  // Load the directory's bundles before the first step (also on resume), so the very
  // first prompt assembly already carries the manifest.
  ctx.on("agent/created", async ({ agent }) => {
    const rt = await runtimeFor(cwdOf(agent));
    await rt.loadBundles();
  });

  // Unload/dedup/nudge: run the shared pass on a view of the surface, then shadow every
  // released result. Appends made here land before the loop derives this step's request.
  ctx.on(
    "agent/pre-step",
    async ({ agent, messages }, next) => {
      const decision = await next();
      if (decision.kind !== "enter") return decision;
      const rt = await runtimeFor(cwdOf(agent));
      const bundles = await rt.loadBundles();
      if (!rt.cfg.enabled || bundles.length === 0) return decision;
      try {
        const events = await surfaceEvents(agent.session);
        const view = buildSessionView(events, messages, isHumanPrompt);
        const plan = planStep(view, rt.cfg, rt.st.getBundles(), String(agent.id), rt.st);
        applyReleases(appenderFor(agent.session), events, plan, (data) => ({
          ...data,
          message: freezeMessage(data.message as Message),
        }));
        if (plan.counts.deduped || plan.counts.unloaded || plan.counts.nudged || plan.releases.length) {
          const freed = plan.releases.reduce((n, r) => n + Math.max(0, r.before.length - r.after.length), 0);
          rt.log(
            `deduped=${plan.counts.deduped} unloaded=${plan.counts.unloaded} nudged=${plan.counts.nudged} ` +
              `shadowed=${plan.releases.length} freed=${freed} chars`,
          );
        }
        if (plan.nudge) return { ...decision, messages: [...decision.messages, nudgeMessage(plan.nudge)] };
      } catch (err) {
        // Never fail the step: the pass is an optimization, a release error is a bug to surface.
        // eslint-disable-next-line no-console
        console.error(`[dsh-plugin-okf-context] release pass failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return decision;
    },
    { prepend: true },
  );
}
