/**
 * opencode 2.x adapter.
 *
 * opencode 2.x changed the plugin contract in three ways; this file absorbs them so the
 * rest of the plugin (operations.ts, messages.ts, state.ts) stays generation-agnostic:
 *
 *   1. A plugin is `{ id, setup(ctx) }` and `setup` registers hooks imperatively on its
 *      context (`ctx.tool.transform`, `ctx.session.hook("context", ...)`) instead of
 *      returning a 1.x `Hooks` object (a returned object is silently ignored).
 *   2. The two 1.x transforms (`experimental.chat.system.transform` and
 *      `experimental.chat.messages.transform`) collapsed into ONE `session.context` event
 *      that carries both `system` and `messages`.
 *   3. Messages are model messages `{ id?, role, content: Part[] }`: a tool call is a
 *      `tool-call` part in an assistant message and its output a separate `tool-result`
 *      part (`result: { type: "text", value }`), not the 1.x `{ info, parts }` +
 *      `part.state.output`.
 *
 * transformOutbound() still does the unload/dedup/nudge work. rewriteV2Messages() shows it
 * a 1.x-shaped VIEW of the 2.x messages and writes the result back as NEW objects — never
 * in place. opencode 2.x hands hooks the very part objects core built for the request (only
 * parts carrying provider metadata are copied), so mutating one could reach stored history.
 * Messages that changed are rebuilt; untouched ones keep their identity.
 */
import { transformOutbound, type TransformCounts, type TransformInput } from "./messages.js";
import { renderManifest } from "./indexing.js";
import type { Message } from "@opencode-ai/sdk";
import type { OkfConfig } from "./config.js";
import type { Bundle } from "./types.js";
import type { PluginState } from "./state.js";

type ViewMessage = TransformInput["messages"][number];
type ViewPart = ViewMessage["parts"][number];

/** A system prompt part (`{ type: "text", text }`; opencode may add cache/metadata). */
export interface V2SystemPart {
  type: "text";
  text: string;
}

/**
 * Fields of a 2.x content part that this plugin reads. Every field but `type` is optional
 * because the other part kinds (reasoning, media, …) pass through untouched.
 */
export interface V2Part {
  type: string;
  /** Text of a text part (a compaction part may carry `null`). */
  text?: string | null;
  /** tool-call / tool-result: the call id. */
  id?: string;
  /** tool-call / tool-result: the tool name (and namespace, when it has one). */
  name?: string;
  namespace?: string;
  /** tool-call: the arguments the model passed. */
  input?: unknown;
  /** tool-result: `{ type: "text" | "json" | "error" | "content", value }`. */
  result?: unknown;
  /** tool-result: set while the call is still running. */
  running?: true;
  /** tool-call / tool-result: the provider ran the call itself. */
  providerExecuted?: boolean;
  /** Carried along untouched. */
  providerMetadata?: unknown;
  cache?: unknown;
}

/** A model message as the `session.context` hook shows it. */
export interface V2Message {
  id?: string;
  role: string;
  content: ReadonlyArray<V2Part> | string;
}

/** The slice of a `session.context` event this plugin reads and rewrites. */
export interface V2ContextEvent<T extends V2Message = V2Message> {
  readonly sessionID: string;
  readonly system: V2SystemPart[];
  messages: T[];
}

/**
 * Handle one `session.context` event: append the L0 manifest to the system prompt and run
 * the outbound unload/dedup/nudge pass over the messages (both outbound-only).
 */
export function transformV2Context<T extends V2Message>(
  event: V2ContextEvent<T>,
  cfg: OkfConfig,
  bundles: Bundle[],
  st: PluginState,
): TransformCounts {
  if (bundles.length === 0) return { deduped: 0, unloaded: 0, nudged: false };
  // L0 manifest (1.x: experimental.chat.system.transform).
  if (cfg.disclosure.injectManifest) {
    event.system.push({ type: "text", text: renderManifest(bundles, cfg.disclosure.maxManifestChars) });
  }
  // L2 unload / dedup / nudge (1.x: experimental.chat.messages.transform).
  const { messages, counts } = rewriteV2Messages(event.messages, cfg, bundles, event.sessionID, st);
  event.messages = messages;
  return counts;
}

/** Where a view part came from, and the text it started with. */
interface Slot {
  /** Index in the 1.x view. */
  view: number;
  /** Index in the 2.x message content. */
  index: number;
  kind: "text" | "tool";
  orig: string;
}

/** A completed, successful tool output — the only result kind that holds an okf_* output. */
function isTextResult(result: unknown): result is { type: "text"; value: string } {
  return (
    typeof result === "object" &&
    result !== null &&
    (result as { type?: unknown }).type === "text" &&
    typeof (result as { value?: unknown }).value === "string"
  );
}

/** Project one 2.x message onto a 1.x `{ info, parts }` view (only text and tool-result parts matter). */
function planMessage(msg: V2Message, calls: ReadonlyMap<string, unknown>): { parts: ViewPart[]; slots: Slot[] } {
  const parts: ViewPart[] = [];
  const slots: Slot[] = [];
  const add = (part: ViewPart, index: number, kind: Slot["kind"], orig: string) => {
    parts.push(part);
    slots.push({ view: parts.length - 1, index, kind, orig });
  };
  if (typeof msg.content === "string") {
    // String content is one text part (only a user message's can carry the nudge).
    add({ type: "text", text: msg.content } as ViewPart, 0, "text", msg.content);
    return { parts, slots };
  }
  msg.content.forEach((p, index) => {
    if (p.type === "text" && typeof p.text === "string") {
      add({ type: "text", text: p.text } as ViewPart, index, "text", p.text);
    } else if (p.type === "tool-result" && p.running !== true && isTextResult(p.result)) {
      // The arguments live in the matching tool-call part, not on the result.
      add(
        {
          type: "tool",
          tool: p.name ?? "",
          callID: p.id ?? "",
          state: { status: "completed", input: calls.get(p.id ?? "") ?? {}, output: p.result.value },
        } as ViewPart,
        index,
        "tool",
        p.result.value,
      );
    }
  });
  return { parts, slots };
}

/** The current text of a view part (tool output, or text-part text). */
function viewText(part: ViewPart | undefined, kind: Slot["kind"]): string | undefined {
  if (!part) return undefined;
  if (kind === "tool") {
    if (part.type !== "tool" || part.state.status !== "completed") return undefined;
    return (part.state as { output: string }).output;
  }
  return part.type === "text" ? part.text : undefined;
}

/**
 * Run transformOutbound over 2.x messages and return the rewritten array. Messages the
 * transform did not touch are returned as the same objects; changed ones are new objects
 * with a new `content` array, so nothing opencode handed us is mutated.
 */
export function rewriteV2Messages<T extends V2Message>(
  messages: T[],
  cfg: OkfConfig,
  bundles: Bundle[],
  sessionID: string,
  st: PluginState,
): { messages: T[]; counts: TransformCounts } {
  // tool-call id -> arguments, so each tool-result can be attributed to its concept/query.
  const calls = new Map<string, unknown>();
  for (const m of messages) {
    if (typeof m.content === "string") continue;
    for (const p of m.content) if (p.type === "tool-call" && p.id !== undefined) calls.set(p.id, p.input);
  }

  const plans = messages.map((m) => planMessage(m, calls));
  const view: ViewMessage[] = messages.map((m, i) => ({ info: { role: m.role } as Message, parts: plans[i]!.parts }));
  const counts = transformOutbound({ messages: view }, cfg, bundles, sessionID, st);

  const out = messages.map((msg, mi) => {
    const { slots, parts: planned } = plans[mi]!;
    const parts = view[mi]!.parts;
    let content: V2Part[] | undefined; // cloned lazily, the first time something changes
    const copy = (): V2Part[] => {
      content ??= typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : [...msg.content];
      return content;
    };
    for (const slot of slots) {
      const now = viewText(parts[slot.view], slot.kind);
      if (now === undefined || now === slot.orig) continue;
      copy()[slot.index] =
        slot.kind === "tool"
          ? { ...copy()[slot.index]!, result: { type: "text", value: now } }
          : { ...copy()[slot.index]!, text: now };
    }
    // Parts the transform appended (the synthetic nudge text on the last user message).
    for (let j = planned.length; j < parts.length; j++) {
      const part = parts[j]!;
      if (part.type === "text" && typeof part.text === "string") copy().push({ type: "text", text: part.text });
    }
    return content ? ({ ...msg, content } as T) : msg;
  });

  return { messages: out, counts };
}
