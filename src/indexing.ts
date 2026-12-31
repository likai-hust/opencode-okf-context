/**
 * Index rendering for okf_list.
 *
 * If a directory has an `index.md`, we parse it (preserve the human-authored entries) and
 * *augment* it with any concepts that aren't listed yet. If no index.md exists, we synthesize
 * one from the bundle's concepts (the OKF spec explicitly allows consumers to do this).
 *
 * Output is always a plain-text list (titles + descriptions), never full concept bodies —
 * that is the whole point of progressive disclosure.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { toPosix } from "./discovery.js";
import { listTypedConceptsForIndex, listSubdirsForIndex, describeConcept, relPathFor } from "./registry.js";
import { extractLinks } from "./validate.js";
import { PLUGIN_VERSION } from "./version.js";
import type { DisclosureConfig } from "./config.js";
import type { Bundle, Concept } from "./types.js";

/**
 * Render a directory index for display in okf_list.
 * `syntax` selects the hint flavor: "tool" (opencode tool-call style — the plugin path,
 * byte-identical to historical output) or "cli" (shell command style for the okf CLI).
 */
export async function renderIndex(
  bundle: Bundle,
  dirRel: string,
  projectDir?: string,
  syntax: "tool" | "cli" = "tool",
): Promise<string> {
  const indexExists = bundle.indexDirs.has(dirRel);
  const authored = indexExists ? await readAuthoredIndex(bundle, dirRel) : "";

  const concepts = listTypedConceptsForIndex(bundle, dirRel);
  const subdirs = listSubdirsForIndex(bundle, dirRel);

  const lines: string[] = [];
  lines.push(`# ${bundle.name} — ${dirRel === "." ? "(root)" : dirRel}/`);
  if (authored) {
    lines.push("", authored.trimEnd());
  }
  if (concepts.length > 0 || subdirs.length > 0) {
    if (authored) lines.push("");
    lines.push("## Concepts");
    for (const c of concepts) {
      const fileHint = projectDir ? `  (file: ${relPathFor(c, projectDir)})` : "";
      const cmd =
        syntax === "cli"
          ? `okf read ${c.id} --bundle ${bundle.name}`
          : `okf_read(id: "${c.id}", bundle: "${bundle.name}")`;
      lines.push(`- ${describeConcept(c)}  → ${cmd}${fileHint}`);
    }
    for (const sub of subdirs) {
      const cmd =
        syntax === "cli"
          ? `okf list ${toPosix(sub)} --bundle ${bundle.name}`
          : `okf_list(path: "${toPosix(sub)}", bundle: "${bundle.name}")`;
      lines.push(`- 📁 ${toPosix(sub)}/  → ${cmd}`);
    }
  }
  return lines.join("\n") + "\n";
}

/** Read the authored index.md body (everything after the optional frontmatter). */
async function readAuthoredIndex(bundle: Bundle, dirRel: string): Promise<string> {
  const abs = dirRel === "." ? join(bundle.root, "index.md") : join(bundle.root, dirRel, "index.md");
  try {
    const raw = (await readFile(abs, "utf8"))
      .replace(/^---[\s\S]*?\n---\n?/, "") // strip frontmatter
      .trim();
    // Drop lines linking to .md files WITHOUT a `type`, so the listing stays consistent
    // with the scheme-B guard (only typed concepts are shown).
    return filterUntypedLinks(raw, bundle, dirRel);
  } catch {
    return "";
  }
}

/**
 * Remove lines from authored index content that link to in-bundle concepts without a `type`.
 * A line is dropped if it contains a markdown link whose target resolves to a concept in the
 * bundle AND that concept has no `type`. Lines without links, external links, and links to
 * typed concepts are always kept.
 */
function filterUntypedLinks(authored: string, bundle: Bundle, dirRel: string): string {
  const lines = authored.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const links = extractLinks(line, dirRel === "." ? "" : dirRel);
    let drop = false;
    for (const link of links) {
      const id = link.replace(/\.md$/i, "");
      const concept = bundle.concepts.get(id);
      if (concept && (concept.type === undefined || concept.type === "")) {
        drop = true; // links to an untyped file → hide this line
        break;
      }
    }
    if (!drop) out.push(line);
  }
  return out.join("\n").trim();
}

/**
 * Lay out a manifest under a character budget: the fixed `head`, then one section per
 * bundle (header + index lines). Degradation is by whole lines — never a mid-line slice,
 * which used to cut the bundle list itself when the budget ran out.
 *
 * Two passes over the BUDGET (the layout stays section-by-section): every bundle header
 * is placed before any index line, so a large first bundle can never hide the existence
 * of the others; index lines then fill what is left, up to `maxIndexConcepts` per
 * bundle. A cut index ends with a "+N more" pointer built by `listCmd(bundle)`; in
 * counts mode (`inlineIndex: false`) that pointer is the only line under each header.
 */
export function layoutManifest(
  bundles: Bundle[],
  d: DisclosureConfig,
  head: string[],
  listCmd: (b: Bundle) => string,
): string {
  const max = Math.max(1, Math.floor(d.maxManifestChars) || 1);
  let used = 0;
  const fits = (n: number) => used + n <= max;

  // The head is fixed, but a tiny budget still drops whole lines rather than slicing.
  const headLines: string[] = [];
  for (const l of head) {
    if (headLines.length > 0 && !fits(l.length + 1)) break;
    headLines.push(l);
    used += l.length + 1;
  }
  if (headLines.length < head.length) return headLines.join("\n") + "\n";

  const sections: Array<{ header: string; lines: string[] }> = [];
  for (const b of bundles) {
    const header = `## ${b.name} (${b.concepts.size} concepts${b.hasLog ? ", has log" : ""})`;
    const hint = d.inlineIndex ? "" : `Start: ${listCmd(b)}\n`;
    const cost = header.length + 1 + hint.length + 1; // + the blank line closing the section
    if (!fits(cost)) break;
    used += cost;
    sections.push({ header, lines: d.inlineIndex ? [] : [`Start: ${listCmd(b)}`] });
  }

  if (d.inlineIndex) {
    sections.forEach((s, i) => {
      const b = bundles[i]!;
      const cs = manifestConcepts(b);
      const cap = Math.min(Math.max(0, Math.floor(d.maxIndexConcepts) || 0), cs.length);
      const more = (n: number) => `- … +${n} more concepts → ${listCmd(b)}`;
      // Any concept after the current one may end up behind a "+N more" line — keep room for it.
      const reserve = more(cs.length).length + 1;
      let shown = 0;
      for (; shown < cap; shown++) {
        const line = manifestConceptLine(cs[shown]!);
        const need = line.length + 1 + (shown + 1 < cs.length ? reserve : 0);
        if (!fits(need)) break;
        used += line.length + 1;
        s.lines.push(line);
      }
      if (shown < cs.length && fits(reserve)) {
        used += reserve;
        s.lines.push(more(cs.length - shown));
      }
    });
  }

  const body = sections.map((s) => [s.header, ...s.lines, ""].join("\n")).join("\n");
  return headLines.join("\n") + "\n" + body;
}

/** One index line for the manifest: the L1 descriptor, plus the id when the title hides it. */
function manifestConceptLine(c: Concept): string {
  const idHint = c.title && c.title !== c.id ? `  (id: ${c.id})` : "";
  return `- ${describeConcept(c)}${idHint}`;
}

/**
 * A bundle's typed concepts in manifest order: alphabetically by displayed name, so the
 * index reads like a glossary and a per-bundle cap cuts the alphabet's tail, not whole
 * sub-directories (sorting by id would drop `tables/*` last in a `glossary/`-first bundle).
 */
function manifestConcepts(b: Bundle): Concept[] {
  return [...b.concepts.values()]
    .filter((c) => c.type !== undefined && c.type !== "")
    .sort((x, y) => {
      const nx = (x.title ?? x.id).toLowerCase();
      const ny = (y.title ?? y.id).toLowerCase();
      return nx < ny ? -1 : nx > ny ? 1 : x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
    });
}

/** Render the L0 manifest (bundle list + inlined index) for the system prompt. */
export function renderManifest(bundles: Bundle[], d: DisclosureConfig): string {
  const head = [
    `# OKF knowledge bundles available (opencode-okf-context v${PLUGIN_VERSION})`,
    "",
    "Trigger the okf_* tools whenever you need domain knowledge — in BOTH situations:",
    "- (reactive) the user asks to understand/explain a concept, metric, table, or term;",
    "- (proactive) YOU need context to write correct code — e.g. you encounter a domain",
    "  noun (metric/table/business term) you're unsure about, or you're about to hardcode",
    "  a value the bundle may define. When unsure, okf_search the term before guessing.",
    "",
    'Trigger phrases (any language): "什么是X / 给我讲讲X / X怎么定义的 / X的口径",',
    '"what is X / explain X / how is X defined".',
    "",
    "Prefer okf_* tools over generic read/glob/grep for any topic the bundles cover.",
    "Only fall back to file tools if the topic is clearly NOT covered here.",
    "",
    "Quick decision guide:",
    "- Heard a specific term/name → okf_search(term) first",
    "- Browse what a bundle contains → okf_list",
    "- Already know the concept id → okf_read directly",
    "- Impact / dependency analysis → okf_refs(id) (who references X / what X references)",
    "",
    ...(d.inlineIndex
      ? [
          "Each bundle below lists its concepts (title — description, cheap); okf_list shows",
          "the rest. okf_read loads full text. Loaded concepts auto-unload after a few turns —",
          "call okf_unload to release sooner, okf_read to reload.",
        ]
      : [
          "Knowledge loads progressively: okf_list shows titles+descriptions (cheap); okf_read",
          "loads full text. Loaded concepts auto-unload after a few turns — call okf_unload to",
          "release sooner, okf_read to reload.",
        ]),
    "",
  ];
  return layoutManifest(bundles, d, head, (b) => `okf_list(bundle: "${b.name}")`);
}
