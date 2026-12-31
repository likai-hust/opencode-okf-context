/**
 * Unit tests for discovery, frontmatter, config merge, and glob matching.
 * Exercises the fixture bundle in fixtures/sample-bundle.
 */
import { test, expect } from "bun:test";
import { join } from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { discoverBundles, parseConcept, conceptIdFromRelPath, isConceptFile, indexDeclaresBundle } from "../src/discovery.js";
import { splitFrontmatter, serializeDoc } from "../src/frontmatter.js";
import { renderManifest } from "../src/indexing.js";
import type { Bundle } from "../src/types.js";
import {
  mergeConfig,
  DEFAULT_CONFIG,
  stripJsonc,
  configPaths,
  loadCliConfig,
  loadConfigFromPaths,
  sharedHomeConfigPaths,
} from "../src/config.js";
import { globMatch, normalizeId, describeConcept, conceptKey } from "../src/registry.js";

const FIXTURE = join(import.meta.dir, "..", "fixtures", "sample-bundle");

// --- discovery --------------------------------------------------------

test("discovers the fixture bundle and parses concepts", async () => {
  const bundles = await discoverBundles({
    projectRoot: FIXTURE,
    scan: false,
    maxDepth: 4,
    configured: [{ path: FIXTURE, name: "demo" }],
  });
  expect(bundles.length).toBe(1);
  const b = bundles[0]!;
  expect(b.name).toBe("demo");
  expect(b.origin).toBe("config");
  expect(b.concepts.size).toBe(3);
  expect(b.concepts.has("tables/customers")).toBe(true);
  expect(b.concepts.has("tables/orders")).toBe(true);
  expect(b.concepts.has("metrics/active_customers")).toBe(true);
  // reserved files are NOT concepts
  expect(b.concepts.has("index")).toBe(false);
  expect(b.concepts.has("log")).toBe(false);
});

test("parseConcept extracts frontmatter convenience fields", async () => {
  const c = await parseConcept(join(FIXTURE, "tables/customers.md"), FIXTURE);
  expect(c.id).toBe("tables/customers");
  expect(c.type).toBe("BigQuery Table");
  expect(c.title).toBe("customers");
  expect(c.description).toContain("Customer master table");
  expect(c.tags).toEqual(["core", "identity"]);
  expect(c.body).toContain("# customers");
});

test("conceptIdFromRelPath strips .md and normalizes separators", () => {
  expect(conceptIdFromRelPath("tables/customers.md")).toBe("tables/customers");
  expect(conceptIdFromRelPath("a.md")).toBe("a");
});

test("isConceptFile rejects reserved names", () => {
  expect(isConceptFile("customers.md")).toBe(true);
  expect(isConceptFile("index.md")).toBe(false);
  expect(isConceptFile("log.md")).toBe(false);
  expect(isConceptFile("readme.txt")).toBe(false);
});

test("indexDeclaresBundle checks okf_version", () => {
  expect(indexDeclaresBundle({ okf_version: "0.2" })).toBe(true);
  expect(indexDeclaresBundle({})).toBe(false);
});

// --- frontmatter ------------------------------------------------------

test("splitFrontmatter parses YAML block", () => {
  const raw = "---\ntype: T\ntitle: x\ntags: [a, b]\n---\n\n# body\n";
  const { frontmatter, body, hasFrontmatter } = splitFrontmatter(raw);
  expect(hasFrontmatter).toBe(true);
  expect(frontmatter.type).toBe("T");
  expect(frontmatter.tags).toEqual(["a", "b"]);
  expect(body.trim()).toBe("# body");
});

test("splitFrontmatter handles no-frontmatter docs", () => {
  const { frontmatter, body, hasFrontmatter } = splitFrontmatter("# just a heading");
  expect(hasFrontmatter).toBe(false);
  expect(frontmatter).toEqual({});
  expect(body).toBe("# just a heading");
});

test("serializeDoc round-trips frontmatter + body", () => {
  const doc = serializeDoc({ type: "T", title: "x" }, "# body");
  expect(doc.startsWith("---")).toBe(true);
  expect(doc).toContain("type: T");
  expect(doc).toContain("# body");
});

// --- config -----------------------------------------------------------

test("mergeConfig deep-merges nested objects", () => {
  const merged = mergeConfig(DEFAULT_CONFIG, { unload: { afterTurns: 5 } });
  expect(merged.unload.afterTurns).toBe(5);
  expect(merged.unload.keepRecent).toBe(DEFAULT_CONFIG.unload.keepRecent); // preserved
});

test("mergeConfig replaces arrays", () => {
  const merged = mergeConfig(DEFAULT_CONFIG, { protectedConcepts: ["a/*"] });
  expect(merged.protectedConcepts).toEqual(["a/*"]);
});

test("stripJsonc removes line and block comments", () => {
  const jsonc = `{
    // a comment
    "a": 1, /* block */
    "b": "x // not a comment"
  }`;
  const obj = JSON.parse(stripJsonc(jsonc));
  expect(obj.a).toBe(1);
  expect(obj.b).toBe("x // not a comment");
});

// --- registry ---------------------------------------------------------

test("globMatch supports * and **", () => {
  expect(globMatch("tables/*", "tables/customers")).toBe(true);
  expect(globMatch("tables/*", "metrics/x")).toBe(false);
  expect(globMatch("tables/*", "tables/sub/deep")).toBe(false); // single * doesn't cross /
  expect(globMatch("tables/**", "tables/sub/deep")).toBe(true);
  expect(globMatch("**", "anything/here")).toBe(true);
});

test("normalizeId strips leading slash and .md", () => {
  expect(normalizeId("/tables/customers")).toBe("tables/customers");
  expect(normalizeId("tables/customers.md")).toBe("tables/customers");
  expect(normalizeId("tables\\customers")).toBe("tables/customers");
});

test("describeConcept formats title + type + description", () => {
  const c = { id: "x", path: "", relPath: "x.md", frontmatter: {}, body: "", type: "Metric", title: "active", description: "count", tags: undefined };
  expect(describeConcept(c)).toBe("active [Metric] — count");
});

test("conceptKey builds bundle::id", () => {
  expect(conceptKey("b", "a/b")).toBe("b::a/b");
});


// --- config layers: shared .agents / host / CLI -------------------------

test("configPaths: shared .agents layers come first, project .agents before .opencode", () => {
  const paths = configPaths("/proj");
  expect(paths.slice(0, 2)).toEqual(sharedHomeConfigPaths());
  const agentsIdx = paths.indexOf(join("/proj", ".agents", "okf.jsonc"));
  const hostIdx = paths.indexOf(join("/proj", ".opencode", "okf.jsonc"));
  expect(agentsIdx).toBeGreaterThan(0);
  expect(hostIdx).toBeGreaterThan(agentsIdx);
});

test("project .agents/okf.jsonc is a shared layer beneath the host layer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "okf-cfg-"));
  try {
    await mkdir(join(dir, ".agents"), { recursive: true });
    await mkdir(join(dir, ".opencode"), { recursive: true });
    await writeFile(join(dir, ".agents", "okf.jsonc"), '{ "scan": { "maxDepth": 2 }, "debug": true }');
    await writeFile(join(dir, ".opencode", "okf.jsonc"), '{ "scan": { "maxDepth": 3 } }');
    const cfg = await loadConfigFromPaths([
      join(dir, ".agents", "okf.jsonc"),
      join(dir, ".opencode", "okf.jsonc"),
    ]);
    expect(cfg.scan.maxDepth).toBe(3); // host layer overrides the shared layer
    expect(cfg.debug).toBe(true); // inherited from the shared layer
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadCliConfig reads .agents + .okf.jsonc; write.enabled counts from either layer", async () => {
  const dir = await mkdtemp(join(tmpdir(), "okf-cli-"));
  try {
    await mkdir(join(dir, ".agents"), { recursive: true });
    await writeFile(
      join(dir, ".agents", "okf.jsonc"),
      '{ "scan": { "maxDepth": 2 }, "write": { "enabled": true } }',
    );
    await writeFile(join(dir, ".okf.jsonc"), '{ "unload": { "afterTurns": 9 } }');
    const { cfg, writeExplicitlyEnabled } = await loadCliConfig(dir);
    expect(cfg.scan.maxDepth).toBe(2); // from the shared .agents layer
    expect(cfg.unload.afterTurns).toBe(9); // from the CLI's own layer
    expect(writeExplicitlyEnabled).toBe(true); // the shared layer enables writes
    // No layer enables writes -> stays read-only even though defaults have write on.
    const dir2 = await mkdtemp(join(tmpdir(), "okf-cli2-"));
    try {
      await writeFile(join(dir2, ".okf.jsonc"), '{ "unload": { "afterTurns": 9 } }');
      const off = await loadCliConfig(dir2);
      expect(off.writeExplicitlyEnabled).toBe(false);
    } finally {
      await rm(dir2, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// The manifest guards build a DisclosureConfig by hand. This proves the keys also survive
// the real path — okf.jsonc → stripJsonc → mergeConfig (deep-merged over the defaults) →
// renderManifest — and that a later layer can flip one key without dropping its siblings.
test("disclosure keys flow from okf.jsonc through mergeConfig into the manifest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "okf-disc-"));
  try {
    await writeFile(join(dir, "shared.jsonc"), '{ "disclosure": { "inlineIndex": false, "maxIndexConcepts": 1 } }');
    await writeFile(join(dir, "host.jsonc"), '{ "disclosure": { "inlineIndex": true } }');
    const bundles = [
      {
        name: "kb", root: "/x", indexDirs: new Set(["."]), hasLog: false, origin: "config" as const,
        concepts: new Map(["a", "b", "c"].map((id) => [id, {
          id, path: `/x/${id}.md`, relPath: `${id}.md`, frontmatter: {}, body: "x",
          type: "T", title: id, description: `d ${id}`, tags: [],
        }])),
      } as Bundle,
    ];
    const indexLines = (m: string) => m.split("\n").filter((l) => l.startsWith("- ") && /\[T\]/.test(l));

    const counts = await loadConfigFromPaths([join(dir, "shared.jsonc")]);
    expect(counts.disclosure.inlineIndex).toBe(false);
    expect(counts.disclosure.maxIndexConcepts).toBe(1);
    // Untouched keys are inherited from the defaults, not clobbered by the partial layer.
    expect(counts.disclosure.maxManifestChars).toBe(DEFAULT_CONFIG.disclosure.maxManifestChars);
    expect(counts.disclosure.injectManifest).toBe(true);
    const m1 = renderManifest(bundles, counts.disclosure);
    expect(m1).toContain('Start: okf_list(bundle: "kb")');
    expect(indexLines(m1)).toEqual([]);

    const layered = await loadConfigFromPaths([join(dir, "shared.jsonc"), join(dir, "host.jsonc")]);
    expect(layered.disclosure).toEqual({ ...DEFAULT_CONFIG.disclosure, inlineIndex: true, maxIndexConcepts: 1 });
    const m2 = renderManifest(bundles, layered.disclosure);
    expect(indexLines(m2)).toEqual(["- a [T] — d a"]); // the cap from the lower layer survives
    expect(m2).toContain('+2 more concepts → okf_list(bundle: "kb")');
    expect(m2).not.toContain("Start: okf_list");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
