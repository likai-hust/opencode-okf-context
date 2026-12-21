/**
 * The seven custom tools registered by the plugin:
 *   okf_list    — browse a bundle / directory index (L1 progressive disclosure)
 *   okf_read    — load a full concept (L2); footer nudges the model to unload when done
 *   okf_search  — keyword search across titles/descriptions/tags/body; returns snippets, not full docs
 *   okf_write   — create/update a concept (partial update supported); updates parent index.md and prepends to log.md
 *   okf_validate— read-only concept validation; emits okf_write fix commands for issues found
 *   okf_unload  — explicitly unload one or all loaded concepts; reports chars freed
 *   okf_refs    — query a concept's reference graph (incoming + outgoing), metadata only; no body loaded
 *
 * This file is a thin wrapper layer: the business logic lives in operations.ts,
 * shared with the `okf` CLI. Tool descriptions and rendered output are a wording contract
 * (tests/prompt-trigger.test.ts) — the plugin path always runs with syntax:"tool" and
 * footer:"plugin", which are byte-identical to the pre-extraction output.
 *
 * One neutral TOOL SPECS table feeds two plugin generations:
 *   - opencode 1.x: buildTools() wraps each spec with the 1.x `tool()` helper (zod args).
 *   - opencode 2.x: buildV2Tools() emits the same spec as a 2.x tool (JSON Schema args).
 * Both must keep descriptions and parameter descriptions byte-identical.
 *
 * Tools return strings (opencode renders tool output as text). okf_read output is what the
 * messages-transform layer later replaces with placeholders — it is the only output we track.
 */
import { tool, type ToolDefinition } from "@opencode-ai/plugin";
import type { Info as V2ToolInfo } from "@opencode/plugin/promise/tool";
import {
  listOp,
  readOp,
  searchOp,
  writeOp,
  validateOp,
  refsOp,
  type OpCtx,
} from "./operations.js";
import { state, type PluginState } from "./state.js";
import { conceptKey } from "./registry.js";
import { normalizeId, resolveConcept } from "./registry.js";
import type { OkfConfig } from "./config.js";
import type { Bundle } from "./types.js";

/** A mutable zod raw shape, as the 1.x `tool({ args })` helper accepts it. */
type ZodShape = { -readonly [K in keyof Parameters<typeof tool>[0]["args"]]: Parameters<typeof tool>[0]["args"][K] };

/** What a tool run needs from the host: the session (unload bookkeeping) and project dir. */
export interface ToolRunCtx {
  sessionID: string;
  directory: string;
}

/** Neutral argument declaration, rendered to zod (1.x) or JSON Schema (2.x). */
export interface ArgSpec {
  type: "string" | "number" | "boolean" | "string[]" | "enum";
  /** Choices, for type "enum". */
  enum?: readonly string[];
  optional?: boolean;
  description: string;
}

/** Generation-neutral tool definition. `A` is the typed arguments the operation expects. */
export interface ToolSpec<A extends Record<string, any> = any> {
  name: string;
  description: string;
  /** Insertion order is the parameter order the model sees. */
  args: Record<string, ArgSpec>;
  run(args: A, ctx: ToolRunCtx): Promise<string>;
}

/** Helper: ensure bundles are loaded; returns them or throws a friendly message. */
async function requireBundles(st: PluginState): Promise<Bundle[]> {
  const bundles = await st.ensureLoaded();
  if (bundles.length === 0) {
    throw new Error(
      "No OKF bundles found. Put markdown files with YAML frontmatter (type: ...) in your project, or configure bundles in the host's okf.jsonc (.opencode/okf.jsonc for opencode, .dsh/okf.jsonc for DSH).",
    );
  }
  return bundles;
}

/** The seven tools as neutral specs. */
export function buildToolSpecs(cfg: OkfConfig, st: PluginState = state): ToolSpec[] {
  /** Plugin execution context: tool syntax + plugin footer (byte-identical output). */
  async function opCtx(directory: string): Promise<OpCtx> {
    return { cfg, bundles: await requireBundles(st), projectDir: directory, syntax: "tool" };
  }

  return [
    {
      name: "okf_list",
      description:
        "List the index of an OKF knowledge bundle (or a sub-directory). Returns concept titles + descriptions only (progressive disclosure), never full documents. Use this before okf_read to discover what's available. Args: bundle (name; omit to list all available bundles), path (sub-directory relative to bundle root; default root).",
      args: {
        bundle: { type: "string", optional: true, description: "Bundle name. Omit to list all available bundles." },
        path: { type: "string", optional: true, description: 'Sub-directory path (e.g. "tables"). Default: root.' },
      },
      async run(args, ctx) {
        return listOp(await opCtx(ctx.directory), args);
      },
    },

    {
      name: "okf_read",
      description:
        'Load the FULL markdown of one or more OKF concepts into context. Only load what you actually need — loaded concepts occupy context until auto-unloaded (after a few turns) or until you call okf_unload. Pass id for a single concept, or ids (array) to load several at once (outputs are separated and the batch is tracked as a whole for unloading). Args: id (concept path, e.g. "tables/customers"), or ids ([...]), bundle (name; omit if only one). Provide exactly one of id / ids.',
      args: {
        id: { type: "string", optional: true, description: 'Concept id, e.g. "tables/customers" (no leading slash, no .md). Mutually exclusive with ids.' },
        ids: { type: "string[]", optional: true, description: 'Array of concept ids, e.g. ["tables/customers", "metrics/active_customers"]. Mutually exclusive with id.' },
        bundle: { type: "string", optional: true, description: "Bundle name. Omit when only one bundle exists." },
      },
      async run(args, ctx) {
        return readOp(await opCtx(ctx.directory), args, { footer: "plugin" });
      },
    },

    {
      name: "okf_search",
      description:
        'THE entry point when you hear a term and want to find what the knowledge base says about it — e.g. the user says "我想了解 customer churn", or you hit "active_customers" in code and aren\'t sure what it means. Keyword search across OKF concepts: metadata first (title/description/tags), body only as fallback. Returns path + snippet per hit, NOT full text — call okf_read on a matched id to load it. Args: query, bundle?(omit to search all), maxResults?(default 10).',
      args: {
        query: { type: "string", description: "Search term (case-insensitive)." },
        bundle: { type: "string", optional: true, description: "Bundle name. Omit to search all bundles." },
        maxResults: { type: "number", optional: true, description: "Max matches to return (default 10)." },
      },
      async run(args, ctx) {
        return searchOp(await opCtx(ctx.directory), args);
      },
    },

    {
      name: "okf_write",
      description:
        'Create, update, or delete an OKF concept document. Writes YAML frontmatter + body to <bundle>/<id>.md, updates the parent directory index.md entry, and prepends a log.md entry under today\'s date. In "update" mode (default), only the fields you pass are changed — others are read from disk and preserved, so you can fix a single field without restating the whole document. In "create" mode all provided fields are written fresh. In "delete" mode the concept file is removed, its index.md entry is dropped, and log.md records the deletion. Args: id, type? (required in create; optional in update), title?, description?, tags?, body? (required in create; optional in update), bundle?, mode ("create"|"update"|"delete", default update).',
      args: {
        id: { type: "string", description: 'Concept id, e.g. "tables/new_table" (no leading slash, no .md).' },
        type: { type: "string", optional: true, description: 'Concept type, e.g. "BigQuery Table", "Metric". Required when creating; optional when updating (omitted = keep current).' },
        title: { type: "string", optional: true, description: "Display title. Defaults to the id. Omit in update to keep current." },
        description: { type: "string", optional: true, description: "One-line description (used in indexes & placeholders). Omit in update to keep current." },
        tags: { type: "string[]", optional: true, description: "Tags. Omit in update to keep current." },
        body: { type: "string", optional: true, description: "Markdown body of the concept. Required when creating; optional when updating (omitted = keep current)." },
        bundle: { type: "string", optional: true, description: "Bundle name. Omit when only one bundle exists." },
        mode: { type: "enum", enum: ["create", "update", "delete"], optional: true, description: '"create" fails if it exists; "update" (default) merges: only passed fields change, others are preserved from disk; "delete" removes the concept file, its index.md entry, and logs the deletion.' },
      },
      async run(args, ctx) {
        return writeOp(await opCtx(ctx.directory), args, () => st.markStale());
      },
    },

    {
      name: "okf_validate",
      description:
        'Read-only validation of OKF documents against concept-level rules (type required; type/title/description/tags well-formed; body non-empty) and, in all:true mode, bundle-level rules (root index.md okf_version, log.md presence, broken cross-links). Does NOT write files. Returns a report listing issues, each with a ready-to-run okf_write(...) fix command (auto-fixable issues are pre-filled; content issues show a placeholder). To actually fix an issue, call okf_write with mode:"update" passing only the changed field(s). Args: id (validate one concept), or bundle/all (validate a whole bundle, incl. bundle-level checks). At least one of id / all must be given.',
      args: {
        id: { type: "string", optional: true, description: 'Concept id to validate, e.g. "tables/customers".' },
        bundle: { type: "string", optional: true, description: "Bundle name. Omit when only one bundle exists." },
        all: { type: "boolean", optional: true, description: "Validate every concept in the bundle AND the bundle itself (ignored if id is given)." },
      },
      async run(args, ctx) {
        const result = await validateOp(await opCtx(ctx.directory), args);
        return result.output;
      },
    },

    {
      name: "okf_unload",
      description:
        'Release one or all loaded OKF concepts from context immediately. The auto-unload would happen anyway after a few turns; call this when you are done with a concept to free context now. The concept stays on disk — okf_read can reload it later. Args: id (one concept), or all: true (every loaded concept), bundle (optional).',
      args: {
        id: { type: "string", optional: true, description: "Concept id to unload." },
        all: { type: "boolean", optional: true, description: "If true, unload every loaded concept." },
        bundle: { type: "string", optional: true, description: "Bundle name. Omit when only one bundle exists." },
      },
      async run(args, ctx) {
        if (args.all) {
          // Collect all known concept keys (best-effort: all concepts in scope).
          const bundles = await requireBundles(st);
          const scope = args.bundle ? bundles.filter((b) => b.name === args.bundle) : bundles;
          const keys: string[] = [];
          for (const b of scope) for (const c of b.concepts.values()) keys.push(conceptKey(b.name, c.id));
          const n = st.unloadAll(ctx.sessionID, keys);
          return `Marked ${n} concept(s) for unload in bundle(s): ${scope.map((b) => b.name).join(", ")}. They will be replaced with placeholders on the next request.`;
        }
        if (!args.id) throw new Error("Provide id or all:true.");
        const bundles = await requireBundles(st);
        const found = resolveConcept(bundles, args.id, args.bundle);
        if (!found) throw new Error(`Concept not found: ${args.id}`);
        const key = conceptKey(found.bundle.name, found.concept.id);
        const wasNew = st.unload(ctx.sessionID, key);
        return `${wasNew ? "Marked" : "Already marked"} concept ${found.concept.id} (bundle ${found.bundle.name}) for unload. It will be replaced with a placeholder on the next request.`;
      },
    },

    {
      name: "okf_refs",
      description:
        'Query the reference graph of a concept WITHOUT loading its full text — returns the incoming (who links to it) and outgoing (what it links to) neighbors, metadata only (title/type/description). Use for impact analysis ("what breaks if I change X?", "who depends on this table?") and discovering hub concepts. Never returns bodies; call okf_read on a neighbor id to load it. Args: id (concept path), bundle (name; omit if only one).',
      args: {
        id: { type: "string", description: 'Concept id, e.g. "tables/orders".' },
        bundle: { type: "string", optional: true, description: "Bundle name. Omit when only one bundle exists." },
      },
      async run(args, ctx) {
        return refsOp(await opCtx(ctx.directory), args);
      },
    },
  ];
}

/** Render neutral args as the 1.x zod shape (`tool.schema` is zod). */
function zodArgs(args: Record<string, ArgSpec>): ZodShape {
  const z = tool.schema;
  const out: ZodShape = {};
  for (const [name, a] of Object.entries(args)) {
    const s =
      a.type === "number"
        ? z.number()
        : a.type === "boolean"
          ? z.boolean()
          : a.type === "string[]"
            ? z.array(z.string())
            : a.type === "enum"
              ? z.enum(a.enum as [string, ...string[]])
              : z.string();
    out[name] = (a.optional ? s.optional() : s).describe(a.description);
  }
  return out;
}

/**
 * Render neutral args as a JSON Schema object for opencode 2.x (`Tool.Info.input`
 * accepts JSON Schema). Mirrors the zod shape: optional args are simply not
 * `required`, unknown keys are rejected (`additionalProperties: false`, as z.object does).
 */
export function jsonArgs(args: Record<string, ArgSpec>): V2ToolInfo["input"] {
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  for (const [name, a] of Object.entries(args)) {
    const property: Record<string, unknown> =
      a.type === "string[]"
        ? { type: "array", items: { type: "string" }, description: a.description }
        : a.type === "enum"
          ? { type: "string", enum: [...(a.enum ?? [])], description: a.description }
          : { type: a.type, description: a.description };
    properties[name] = property;
    if (!a.optional) required.push(name);
  }
  const schema: Record<string, unknown> = { type: "object", properties, additionalProperties: false };
  if (required.length > 0) schema.required = required;
  return schema as V2ToolInfo["input"];
}

/**
 * opencode 1.x registration: `{ okf_list: tool(...), ... }` returned from the plugin function.
 * The return type is spelled out: an inferred one would name zod's internals through
 * whichever zod copy the SDK resolves, which breaks declaration emit when another
 * dependency hoists a different zod to the top of node_modules.
 */
export function buildTools(cfg: OkfConfig, st: PluginState = state): Record<string, ToolDefinition> {
  const tools: Record<string, ToolDefinition> = {};
  for (const spec of buildToolSpecs(cfg, st)) {
    tools[spec.name] = tool({
      description: spec.description,
      args: zodArgs(spec.args),
      async execute(args: Record<string, any>, context: { sessionID: string; directory: string }) {
        return spec.run(args ?? {}, { sessionID: context.sessionID, directory: context.directory });
      },
    });
  }
  return tools;
}

/**
 * opencode 2.x registration: the same specs as 2.x tool values, added through
 * `ctx.tool.transform((editor) => editor.add(...))`.
 *
 * `codemode: false` is load-bearing. By default opencode 2.x routes plugin tools through
 * its `execute` tool (the model writes `await tools.okf_read(...)`), which merges every
 * inner result into ONE `execute` result — the unload layer could no longer locate an
 * individual okf_read output to replace. Direct calls keep one tool-call/tool-result pair
 * per okf_* invocation, exactly the 1.x shape messages.ts relies on.
 */
export function buildV2Tools(cfg: OkfConfig, directory: string, st: PluginState = state): V2ToolInfo[] {
  return buildToolSpecs(cfg, st).map((spec) => ({
    name: spec.name,
    description: spec.description,
    input: jsonArgs(spec.args),
    options: { codemode: false },
    async execute(args: unknown, context: { sessionID: string }) {
      const output = await spec.run((args ?? {}) as Record<string, any>, {
        sessionID: context.sessionID,
        directory,
      });
      return { content: output };
    },
  }));
}

// Re-export splitFrontmatter for tooling that wants to reparse after writes.
export { splitFrontmatter } from "./frontmatter.js";
