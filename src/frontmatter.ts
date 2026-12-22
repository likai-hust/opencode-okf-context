/**
 * Minimal YAML frontmatter parsing / serialization.
 *
 * OKF files are markdown with an optional leading `---\n...\n---` block. We use the
 * `yaml` package for correctness but keep the frontmatter boundary handling here so
 * the rest of the code deals with plain {frontmatter, body} objects.
 */
import { parse, stringify } from "yaml";

/** Parsed split of a markdown document. */
export interface SplitDoc {
  frontmatter: Record<string, unknown>;
  body: string;
  /** Whether the source started with a frontmatter block. */
  hasFrontmatter: boolean;
  /** YAML parse error message, when the frontmatter block is malformed (frontmatter is {}) . */
  yamlError?: string;
}

const DELIM = "---";
/**
 * Frontmatter boundary. Tolerances beyond the strict `^---\n...\n---\n` shape (all seen in
 * real repositories — files written on Windows or edited by tools that insert a blank
 * first line):
 *  - optional UTF-8 BOM before the opening delimiter;
 *  - leading whitespace (blank first line(s), indentation) before the opening `---` —
 *    without this, a blank first line silently voids the whole frontmatter block and a
 *    bundle root whose only marker is `okf_version` stops being recognized at all;
 *  - CRLF line endings anywhere (also matched before by `\r?\n`);
 *  - trailing blanks/tabs after the closing `---`.
 * The matched prefix (including any leading whitespace) is consumed, so the body starts
 * right after the closing delimiter.
 */
const FRONTMATTER_RE = /^\uFEFF?\s*---\r?\n([\s\S]*?)\r?\n---[\t ]*\r?\n?/;

/** Split raw markdown into frontmatter object and body string. */
export function splitFrontmatter(raw: string): SplitDoc {
  const m = raw.match(FRONTMATTER_RE);
  if (!m) {
    return { frontmatter: {}, body: raw, hasFrontmatter: false };
  }
  const fmText = m[1] ?? "";
  const body = raw.slice(m[0].length);
  let frontmatter: Record<string, unknown> = {};
  let yamlError: string | undefined;
  if (fmText.trim().length > 0) {
    try {
      const parsed = parse(fmText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        frontmatter = parsed as Record<string, unknown>;
      }
    } catch (e) {
      // Malformed YAML: never throw — degrade to empty frontmatter and surface the error
      // via yamlError so okf_validate can report it (a single bad file must not break
      // discovery of the whole bundle).
      yamlError = e instanceof Error ? e.message : String(e);
    }
  }
  return { frontmatter, body, hasFrontmatter: true, yamlError };
}

/** Coerce an unknown frontmatter value into a plain string for display. */
export function asString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

/** Coerce an unknown frontmatter value into a string array. */
export function asStringArray(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const arr = Array.isArray(value) ? value : [value];
  const out = arr.map((v) => asString(v)).filter((v): v is string => v !== undefined);
  return out.length > 0 ? out : undefined;
}

/**
 * Reconstruct a markdown document from frontmatter + body.
 * Always emits a frontmatter block (OKF concepts require at least `type`).
 */
export function serializeDoc(frontmatter: Record<string, unknown>, body: string): string {
  const fmText = stringify(frontmatter, { lineWidth: 0 }).trimEnd();
  return `${DELIM}\n${fmText}\n${DELIM}\n\n${body.trimEnd()}\n`;
}
