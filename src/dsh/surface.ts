/**
 * DSH adapter, pure part: project a DSH session surface into the 1.x-shaped message view
 * that `transformOutbound` already understands, and turn its in-place rewrites back into
 * surface-replace appends.
 *
 * DSH has no outbound-only hook — the request the loop builds is deep-frozen, and the
 * only sanctioned way to change what the model sees in OLD history is to append a new
 * `tool/result` event carrying `surfaceOp: { op: "replace", startSeq, endSeq }` (the
 * primitive compaction uses; the original row stays byte-identical in the log, only the
 * model-visible projection folds in the replacement). One step's work is therefore:
 *   1. project the current surface (plus the user messages entering this step) into a view;
 *   2. run the same `transformOutbound` the opencode hosts run — on the view, in place;
 *   3. diff: every tool slot whose output changed becomes one release (a replacement
 *      tool/result event); a changed trailing user text becomes a nudge message.
 *
 * Results that are already OKF placeholders are left out of the view: a released slot is
 * released for good (the shadowing is durable), is never processed twice, and never
 * counts as retained context.
 *
 * Everything here is structural (`SurfaceEventLike`, `SurfaceAppender`) so it can be
 * unit-tested with plain objects; dsh/index.ts binds it to the real Cordis session.
 */
import type { Message, Part } from "@opencode-ai/sdk";
import type { OkfConfig } from "../config.js";
import { transformOutbound, type TransformCounts, type TransformInput } from "../messages.js";
import { isOkfPlaceholder } from "../registry.js";
import { state, type PluginState } from "../state.js";
import type { Bundle } from "../types.js";

/** One event on the session's current surface (what `deriveMessages()` folds). */
export interface SurfaceEventLike {
  seq: number;
  type: string;
  data: unknown;
}

/** A user message entering the current step (`agent/pre-step` payload). */
export interface UserMessageLike {
  content?: unknown;
  /** Producer of the message: `{ kind: "user" }` for a human prompt, another kind for injected context. */
  source?: { kind?: string };
}

/** The intent that makes an appended `tool/result` shadow one current surface node. */
export interface ReplaceIntent {
  surfaceOp: { op: "replace"; startSeq: number; endSeq: number };
  sourceEventSeqs: number[];
}

/** The slice of a DSH session the adapter writes through. */
export interface SurfaceAppender {
  append(type: "tool/result", data: unknown, options: ReplaceIntent): unknown;
}

/** A tool slot in the view and the surface event it was projected from. */
export interface ViewSlot {
  msgIndex: number;
  partIndex: number;
  seq: number;
  callId: string;
  tool: string;
  /** Output text as stored (never a placeholder — those are not projected). */
  before: string;
}

export interface SessionView {
  input: TransformInput;
  slots: ViewSlot[];
  /** View index / original text of the last user message (the nudge anchor). */
  lastUserIndex: number;
  lastUserText: string;
}

/** One stored tool result to be shadowed by a placeholder. */
export interface ReleasePlan {
  seq: number;
  callId: string;
  before: string;
  after: string;
}

export interface StepPlan {
  releases: ReleasePlan[];
  /** Text of the soft nudge to add as a message, when the pass injected one. */
  nudge: string | null;
  counts: TransformCounts;
}

/** Must match messages.ts: the tag that marks an injected nudge. */
export const NUDGE_TAG = "%%okf-nudge%%";

const OKF_TOOLS = new Set(["okf_read", "okf_search"]);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRec = Record<string, any>;

/** Text carried by a ContentBlock[] (text blocks; nested blocks) or a plain string. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    if (typeof b.text === "string") out += b.text;
    else if (b.content !== undefined && b.content !== null) out += textOf(b.content);
  }
  return out;
}

/** The `tool/result` event data as stored: `{ turn, step, message: ToolResultMessage, … }`. */
export interface ToolResultDataLike {
  turn?: number;
  step?: number;
  message?: {
    toolCallId?: string;
    source?: { callId?: string };
    isError?: boolean;
    content?: unknown;
  };
  error?: unknown;
  [key: string]: unknown;
}

/** Stored text of a `tool/result` event (the rendered content the model saw). */
export function resultText(data: ToolResultDataLike): string {
  return textOf(data?.message?.content);
}

/** The call a `tool/result` event answers (`ToolResultMessage.toolCallId`). */
export function resultCallId(data: ToolResultDataLike): string | undefined {
  if (typeof data?.message?.toolCallId === "string") return data.message.toolCallId;
  const callId = data?.message?.source?.callId;
  return typeof callId === "string" ? callId : undefined;
}

function resultIsError(data: ToolResultDataLike): boolean {
  return data?.message?.isError === true || data?.error !== undefined;
}

/** Tool arguments of a `tool/call` event (a JSON string in the log). */
function parseArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      const v = JSON.parse(raw);
      return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch {
      return {};
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

/**
 * Project the surface events (in order) plus the incoming user messages into the view.
 * Only what the unload logic needs is projected: user messages (turn counting, nudge
 * anchor) and live okf_read / okf_search results (one view message each, in log order).
 *
 * `isUserTurn` tells a human prompt from injected context (DSH logs both as
 * `user/message`); only prompts advance the turn count that auto-unload is based on.
 */
export function buildSessionView(
  events: SurfaceEventLike[],
  incoming: UserMessageLike[] = [],
  isUserTurn: (message: UserMessageLike | undefined) => boolean = () => true,
): SessionView {
  const messages: TransformInput["messages"] = [];
  const slots: ViewSlot[] = [];
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
  let lastUserIndex = -1;
  let lastUserText = "";

  // A `user/message` event's data is the UserMessage itself.
  const addUser = (id: string, data: unknown): void => {
    const message = data as UserMessageLike | undefined;
    const text = textOf(message?.content);
    // Nudges travel as their own user messages; they must not count as user turns.
    if (text.includes(NUDGE_TAG)) return;
    const prompt = isUserTurn(message);
    messages.push({
      info: { role: prompt ? "user" : "injected", id } as unknown as Message,
      parts: [{ type: "text", text }] as unknown as Part[],
    });
    if (prompt) {
      lastUserIndex = messages.length - 1;
      lastUserText = text;
    }
  };

  for (const ev of events) {
    const data = (ev.data ?? {}) as AnyRec;
    if (ev.type === "tool/call") {
      if (typeof data.callId === "string") {
        calls.set(data.callId, { name: String(data.name ?? ""), args: parseArguments(data.arguments ?? data.input) });
      }
      continue;
    }
    if (ev.type === "tool/result") {
      const callId = resultCallId(data);
      const call = callId ? calls.get(callId) : undefined;
      if (!callId || !call || !OKF_TOOLS.has(call.name)) continue;
      if (resultIsError(data)) continue;
      const before = resultText(data);
      if (isOkfPlaceholder(before)) continue; // released for good
      const part = {
        type: "tool",
        tool: call.name,
        callID: callId,
        state: { status: "completed", input: call.args, output: before },
      };
      slots.push({ msgIndex: messages.length, partIndex: 0, seq: ev.seq, callId, tool: call.name, before });
      messages.push({
        info: { role: "tool", id: `tool-${ev.seq}` } as unknown as Message,
        parts: [part] as unknown as Part[],
      });
      continue;
    }
    if (ev.type === "user/message") {
      addUser(`user-${ev.seq}`, data);
    }
  }
  incoming.forEach((m, i) => addUser(`incoming-${i}`, m));

  return { input: { messages }, slots, lastUserIndex, lastUserText };
}

/**
 * Run the shared unload/dedup/nudge pass on the view and diff it against the stored
 * text: changed tool outputs become releases, a changed nudge anchor becomes a nudge.
 */
export function planStep(
  view: SessionView,
  cfg: OkfConfig,
  bundles: Bundle[],
  sessionID: string,
  st: PluginState = state,
): StepPlan {
  const counts = transformOutbound(view.input, cfg, bundles, sessionID, st);
  const releases: ReleasePlan[] = [];
  for (const slot of view.slots) {
    const part = view.input.messages[slot.msgIndex]!.parts[slot.partIndex] as unknown as AnyRec;
    const after: string = part?.state?.output ?? "";
    if (after !== slot.before) releases.push({ seq: slot.seq, callId: slot.callId, before: slot.before, after });
  }
  let nudge: string | null = null;
  if (counts.nudged && view.lastUserIndex >= 0) {
    const textPart = view.input.messages[view.lastUserIndex]!.parts.find((p) => p.type === "text") as
      | unknown as AnyRec
      | undefined;
    const now: string = textPart?.text ?? "";
    const idx = now.lastIndexOf(NUDGE_TAG);
    if (now !== view.lastUserText && idx !== -1) {
      nudge = now.slice(idx + NUDGE_TAG.length).trim();
    }
  }
  return { releases, nudge, counts };
}

/**
 * The replacement event data for a stored tool result: identical to the original except
 * the message `content` — the only change the surface validator accepts ("tool/result
 * surface replacement may change only content").
 */
export function replacementData(data: ToolResultDataLike, text: string): ToolResultDataLike {
  if (!data?.message) throw new Error("okf-context: cannot shadow a tool/result without a message");
  return {
    ...data,
    message: { ...data.message, content: [{ type: "text", text }] },
  };
}

/** The exact `append` arguments that shadow `ev` with the planned placeholder. */
export function releaseAppendArgs(
  ev: SurfaceEventLike,
  plan: Pick<ReleasePlan, "after">,
  wrap: (data: ToolResultDataLike) => unknown = (d) => d,
): { type: "tool/result"; data: unknown; options: ReplaceIntent } {
  return {
    type: "tool/result",
    data: wrap(replacementData(ev.data as ToolResultDataLike, plan.after)),
    options: {
      surfaceOp: { op: "replace", startSeq: ev.seq, endSeq: ev.seq },
      sourceEventSeqs: [ev.seq],
    },
  };
}

/**
 * Shadow every planned result; returns how many events were appended. `wrap` lets the
 * host finalize the replacement message (DSH freezes it before publication).
 */
export function applyReleases(
  session: SurfaceAppender,
  events: SurfaceEventLike[],
  plan: StepPlan,
  wrap?: (data: ToolResultDataLike) => unknown,
): number {
  const bySeq = new Map(events.map((e) => [e.seq, e] as const));
  let appended = 0;
  for (const r of plan.releases) {
    const ev = bySeq.get(r.seq);
    if (!ev) continue;
    const { type, data, options } = releaseAppendArgs(ev, r, wrap);
    session.append(type, data, options);
    appended++;
  }
  return appended;
}
