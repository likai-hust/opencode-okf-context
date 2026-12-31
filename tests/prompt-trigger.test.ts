/**
 * Prompt trigger tests.
 *
 * Two layers:
 *  1. STATIC (always runs, zero cost): pins the trigger-critical wording in the
 *     L0 manifest and okf_search description. If someone rewrites the prompts and
 *     drops a trigger element, these fail — protecting the plugin's hit rate.
 *  2. E2E hit-rate (opt-in, real LLM cost): run `OKF_TRIGGER_E2E=1 bun test
 *     tests/prompt-trigger.test.ts` to fire a set of natural-language queries at a
 *     real `opencode run` in this project and measure how many trigger okf_* tools.
 *
 * The E2E layer shells out to the opencode CLI (`opencode run --format json`),
 * which loads this project's dogfood plugin (.opencode/plugin/okf.ts) plus the
 * auto-scanned bundles — the same conditions a real user hits.
 */
import { test, expect, describe } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { renderManifest } from "../src/indexing.js";
import { DEFAULT_CONFIG, type DisclosureConfig } from "../src/config.js";
import { PLUGIN_VERSION } from "../src/version.js";
import type { Bundle, Concept } from "../src/types.js";

const PROJECT = resolve(import.meta.dir, "..");
const E2E = process.env.OKF_TRIGGER_E2E === "1";

/** A bundle of `n` typed concepts under `dir/`, titled with the leaf name (the common OKF layout). */
function makeBundle(name: string, n: number, dir = "tables"): Bundle {
  const concepts = new Map<string, Concept>();
  for (let i = 0; i < n; i++) {
    const leaf = `c${String(i).padStart(2, "0")}`;
    const id = `${dir}/${leaf}`;
    concepts.set(id, {
      id,
      path: `/x/${id}.md`,
      relPath: `${id}.md`,
      frontmatter: {},
      body: "x",
      type: "Table",
      title: leaf,
      description: `Concept number ${i}.`,
      tags: [],
    });
  }
  return { name, root: "/x", concepts, indexDirs: new Set(["."]), hasLog: false, origin: "config" };
}

const disclosure = (over: Partial<DisclosureConfig> = {}): DisclosureConfig => ({
  ...DEFAULT_CONFIG.disclosure,
  ...over,
});

// ---------- Part 1: static prompt guards ----------

describe("prompt wording guards (static, zero cost)", () => {
  // Render the manifest with the sample bundle so we test the real bytes.
  const sampleBundles = [
    {
      name: "kb",
      root: "/x",
      concepts: new Map([["tables/customers", { id: "tables/customers", type: "BigQuery Table", title: "customers", description: "Customer master table.", body: "x", path: "/x/tables/customers.md", relPath: "tables/customers.md", frontmatter: {}, tags: [] } as any]]),
      indexDirs: new Set(["."]),
      hasLog: true,
      origin: "config" as const,
    },
  ];
  const manifest = renderManifest(sampleBundles, DEFAULT_CONFIG.disclosure);

  test("manifest triggers on BOTH reactive and proactive situations", () => {
    expect(manifest).toContain("reactive");
    expect(manifest).toContain("proactive");
    expect(manifest).toContain("write correct code");
  });

  test("manifest tells the model to okf_search before guessing", () => {
    expect(manifest).toContain("okf_search the term before guessing");
  });

  test("manifest carries bilingual trigger phrases", () => {
    expect(manifest).toContain("什么是X");
    expect(manifest).toContain("给我讲讲X");
    expect(manifest).toContain("what is X");
  });

  test("manifest carries the quick decision guide", () => {
    expect(manifest).toContain("Quick decision guide");
    expect(manifest).toContain("okf_search(term) first");
    expect(manifest).toContain("Browse what a bundle contains");
    expect(manifest).toContain("Already know the concept id");
  });

  test("manifest tells the model to prefer okf_* over generic file tools", () => {
    expect(manifest).toContain("Prefer okf_* tools over generic read/glob/grep");
  });

  test("manifest stays within the default char budget for 1 bundle", () => {
    expect(manifest.length).toBeLessThanOrEqual(DEFAULT_CONFIG.disclosure.maxManifestChars);
    expect(manifest).toContain("kb");
  });

  test("okf_search description leads with the trigger scenario", async () => {
    const { buildTools } = await import("../src/tools.js");
    const { DEFAULT_CONFIG } = await import("../src/config.js");
    const tools = buildTools(DEFAULT_CONFIG);
    const desc = tools.okf_search.description;
    // The FIRST words must be the use case, not implementation detail.
    expect(desc.startsWith("THE entry point when you hear a term")).toBe(true);
    expect(desc).toContain("我想了解");
    expect(desc).toContain("call okf_read on a matched id to load it");
  });

  test("okf_read description tells the model to unload when done", async () => {
    const { buildTools } = await import("../src/tools.js");
    const { DEFAULT_CONFIG } = await import("../src/config.js");
    const tools = buildTools(DEFAULT_CONFIG);
    expect(tools.okf_read.description).toContain("okf_unload");
    expect(tools.okf_read.description).toContain("Only load what you actually need");
  });
});

// ---------- Part 1b: the inlined index ----------
//
// The instructions above only tell the model WHEN to use okf_*; the inlined index is what
// gives it something to match a task's domain nouns against. These guards pin that signal
// and the budget rules that keep it from turning into a mid-line truncation.

describe("manifest inlines the bundle index (static)", () => {
  test("inlines title — description lines, with the id when the title hides it", () => {
    const m = renderManifest([makeBundle("kb", 2)], disclosure());
    expect(m).toContain("## kb (2 concepts)");
    expect(m).toContain("- c00 [Table] — Concept number 0.  (id: tables/c00)");
    expect(m).toContain("- c01 [Table] — Concept number 1.  (id: tables/c01)");
    // No title → the id is the displayed name, so no id hint is appended.
    const untitled = makeBundle("u", 1);
    untitled.concepts.get("tables/c00")!.title = undefined;
    const mu = renderManifest([untitled], disclosure());
    expect(mu).toContain("- tables/c00 [Table] — Concept number 0.\n");
    expect(mu).not.toContain("(id:");
  });

  test("orders the index alphabetically by displayed name, across sub-directories", () => {
    const b = makeBundle("kb", 0);
    const add = (id: string, title: string, description: string) =>
      b.concepts.set(id, { id, path: `/x/${id}.md`, relPath: `${id}.md`, frontmatter: {}, body: "x", type: "T", title, description, tags: [] });
    add("glossary/zeta", "zeta", "Z");
    add("tables/alpha", "alpha", "A");
    add("metrics/mid", "mid", "M");
    const m = renderManifest([b], disclosure());
    const [alpha, mid, zeta] = ["- alpha", "- mid", "- zeta"].map((s) => m.indexOf(s));
    expect(alpha!).toBeGreaterThan(0);
    expect(alpha!).toBeLessThan(mid!);
    expect(mid!).toBeLessThan(zeta!);
  });

  test("caps the index per bundle and points the rest at okf_list", () => {
    const m = renderManifest([makeBundle("kb", 40)], disclosure({ maxIndexConcepts: 30, maxManifestChars: 100000 }));
    expect(m).toContain("## kb (40 concepts)");
    expect(m).toContain("- c29 [Table]");
    expect(m).not.toContain("- c30 [Table]");
    expect(m).toContain('- … +10 more concepts → okf_list(bundle: "kb")');
  });

  test("a fully inlined bundle gets no '+N more' line", () => {
    const m = renderManifest([makeBundle("kb", 3)], disclosure());
    expect(m).not.toContain("more concepts");
  });

  test("a 16-concept bundle inlines completely under the default budget", () => {
    const m = renderManifest([makeBundle("kb", 16)], disclosure());
    expect(m).toContain("- c15 [Table]");
    expect(m).not.toContain("more concepts");
    expect(m.length).toBeLessThanOrEqual(DEFAULT_CONFIG.disclosure.maxManifestChars);
  });

  test("never exceeds the budget and degrades by whole lines", () => {
    const m = renderManifest([makeBundle("kb", 200)], disclosure({ maxIndexConcepts: 30, maxManifestChars: 2000 }));
    expect(m.length).toBeLessThanOrEqual(2000);
    // The header survives, the index is cut on a line boundary, and the cut is announced.
    expect(m).toContain("## kb (200 concepts)");
    expect(m).toContain("more concepts → okf_list");
    expect(m).toMatch(/\n- c00 \[Table\]/);
    for (const line of m.split("\n").filter((l) => l.startsWith("- c"))) {
      expect(line).toMatch(/^- c\d+ \[Table\] — Concept number \d+\.\s*\(id: tables\/c\d+\)$/);
    }
  });

  test("a tight budget cuts the big bundle's index, never the other bundles' headers", () => {
    // Pass 1 budgets every header first: 200 concepts in the first bundle cannot starve
    // the second out of the manifest. The layout stays section-by-section.
    const m = renderManifest([makeBundle("big", 200), makeBundle("small", 2)], disclosure({ maxIndexConcepts: 30, maxManifestChars: 1800 }));
    expect(m).toContain("## big (200 concepts)");
    expect(m).toContain("## small (2 concepts)");
    expect(m).toContain("more concepts → okf_list");
    expect(m.length).toBeLessThanOrEqual(1800);
    const bigHdr = m.indexOf("## big (200 concepts)");
    const smallHdr = m.indexOf("## small (2 concepts)");
    const firstLine = m.indexOf("- c00 [Table]");
    expect(firstLine).toBeGreaterThan(bigHdr);
    expect(firstLine).toBeLessThan(smallHdr);
    // With room to spare, the small bundle's own index is inlined too.
    const roomy = renderManifest([makeBundle("big", 200), makeBundle("small", 2)], disclosure({ maxIndexConcepts: 30, maxManifestChars: 3200 }));
    expect(roomy.match(/- c01 \[Table\]/g)?.length).toBe(2);
    expect(roomy.length).toBeLessThanOrEqual(3200);
    // … under its own header, not under the big one's.
    const smallHdr2 = roomy.indexOf("## small (2 concepts)");
    const smallIdx = roomy.indexOf("- c00 [Table]", smallHdr2);
    expect(smallIdx).toBeGreaterThan(smallHdr2);
    expect(roomy.slice(smallHdr2, smallIdx)).not.toContain("## big");
  });

  test("counts mode (inlineIndex: false) keeps the Start hint and inlines nothing", () => {
    const m = renderManifest([makeBundle("kb", 3)], disclosure({ inlineIndex: false }));
    // Byte-exact section: the `Start:` prefix once regressed away (caught only in diff review).
    expect(m).toContain('## kb (3 concepts)\nStart: okf_list(bundle: "kb")\n');
    expect(m).toContain("Knowledge loads progressively");
    expect(m).not.toContain("- c00");
  });

  test("the closing paragraph is whole in each mode — never a splice of the two", () => {
    // Regression: inline mode once read "…okf_list shows more.\nloads full text. …" — the
    // inline first line spliced onto the counts-mode continuation. Caught only by reading
    // real bytes; both paragraphs are pinned byte-for-byte so it cannot come back.
    const inline = renderManifest([makeBundle("kb", 1)], disclosure());
    expect(inline).toContain(
      "Each bundle below lists its concepts (title — description, cheap); okf_list shows\n" +
        "the rest. okf_read loads full text. Loaded concepts auto-unload after a few turns —\n" +
        "call okf_unload to release sooner, okf_read to reload.\n",
    );
    expect(inline).not.toContain("Knowledge loads progressively");
    expect(inline).not.toContain("okf_list shows more.\nloads full text");
    const counts = renderManifest([makeBundle("kb", 1)], disclosure({ inlineIndex: false }));
    expect(counts).toContain(
      "Knowledge loads progressively: okf_list shows titles+descriptions (cheap); okf_read\n" +
        "loads full text. Loaded concepts auto-unload after a few turns — call okf_unload to\n" +
        "release sooner, okf_read to reload.\n",
    );
    expect(counts).not.toContain("Each bundle below lists");
    // In both modes the version self-report is in the title line (the user's build check).
    for (const m of [inline, counts]) {
      expect(m.split("\n")[0]).toBe(`# OKF knowledge bundles available (opencode-okf-context v${PLUGIN_VERSION})`);
    }
  });

  test("the id hint appears only when the title hides the id", () => {
    // The first index line of the bundle section (the head has "- " bullets of its own).
    const line = (m: string) => m.split("\n## kb (1 concepts)\n")[1]!.split("\n")[0]!;
    const differs = makeBundle("kb", 1); // title "c00" ≠ id "tables/c00" → hint
    const same = makeBundle("kb", 1);
    same.concepts.get("tables/c00")!.title = "tables/c00"; // title === id → the name is the id
    const untitled = makeBundle("kb", 1);
    untitled.concepts.get("tables/c00")!.title = undefined;
    expect(line(renderManifest([differs], disclosure()))).toBe("- c00 [Table] — Concept number 0.  (id: tables/c00)");
    expect(line(renderManifest([same], disclosure()))).toBe("- tables/c00 [Table] — Concept number 0.");
    expect(line(renderManifest([untitled], disclosure()))).toBe("- tables/c00 [Table] — Concept number 0.");
  });

  test("ordering ignores case and breaks ties by id", () => {
    const b = makeBundle("kb", 0);
    const add = (id: string, title: string, description: string) =>
      b.concepts.set(id, { id, path: `/x/${id}.md`, relPath: `${id}.md`, frontmatter: {}, body: "x", type: "T", title, description, tags: [] });
    add("metrics/zeta", "Zeta", "Z");
    add("tables/alpha", "ALPHA", "A");
    add("runbooks/beta", "beta", "lower");
    add("glossary/beta", "Beta", "upper");
    const m = renderManifest([b], disclosure());
    const pos = ["- ALPHA", "- Beta", "- beta", "- Zeta"].map((s) => m.indexOf(s));
    expect(pos[0]!).toBeGreaterThan(0);
    expect(pos[1]!).toBeGreaterThan(pos[0]!);
    expect(pos[2]!).toBeGreaterThan(pos[1]!); // same name, different case → id order
    expect(pos[3]!).toBeGreaterThan(pos[2]!);
  });

  test("maxIndexConcepts: 0 is counts-plus-pointer, huge shows all, garbage never throws", () => {
    const zero = renderManifest([makeBundle("kb", 3)], disclosure({ maxIndexConcepts: 0 }));
    expect(zero).toContain('## kb (3 concepts)\n- … +3 more concepts → okf_list(bundle: "kb")\n');
    expect(zero).not.toContain("- c0");
    const huge = renderManifest([makeBundle("kb", 3)], disclosure({ maxIndexConcepts: 99 }));
    expect(huge).toContain("- c02");
    expect(huge).not.toContain("more concepts");
    for (const v of [Number.NaN, -5, 1.9]) {
      const m = renderManifest([makeBundle("kb", 2)], disclosure({ maxIndexConcepts: v }));
      expect(m).toContain("more concepts"); // NaN/-5 → 0; 1.9 → floor 1
      expect(m.split("\n").filter((l) => l.startsWith("- c")).length).toBe(Math.max(0, Math.floor(v) || 0));
    }
  });

  test("a budget that fits only the head lists nothing — and still ends cleanly", () => {
    const headOnly = renderManifest([], disclosure({ maxManifestChars: 100000 }));
    const exact = renderManifest([makeBundle("kb", 3)], disclosure({ maxManifestChars: headOnly.length }));
    expect(exact).toBe(headOnly); // the header did not fit → not listed, nothing sliced
    const hdr = "## kb (3 concepts)\n";
    const withHeader = renderManifest([makeBundle("kb", 3)], disclosure({ maxManifestChars: headOnly.length + hdr.length + 1 }));
    expect(withHeader).toContain(hdr);
    expect(withHeader).not.toContain("- c0");
    const pointer = '- … +3 more concepts → okf_list(bundle: "kb")\n';
    const withPointer = renderManifest([makeBundle("kb", 3)], disclosure({ maxManifestChars: headOnly.length + hdr.length + 1 + pointer.length }));
    expect(withPointer).toContain(pointer);
    expect(withPointer).not.toContain("- c0");
  });

  test("garbage budgets never throw and never produce a partial line", () => {
    for (const v of [0, -1, Number.NaN, 1.5]) {
      const m = renderManifest([makeBundle("kb", 3)], disclosure({ maxManifestChars: v }));
      expect(m.split("\n")[0]).toMatch(/^# OKF knowledge bundles available \(opencode-okf-context v[\d.]+\)$/);
      expect(m.endsWith("\n")).toBe(true);
      expect(m).not.toContain("## kb");
    }
  });

  test("a tiny budget drops whole lines instead of slicing mid-line", () => {
    const m = renderManifest([makeBundle("kb", 3)], disclosure({ maxManifestChars: 100 }));
    const lines = m.split("\n");
    expect(lines[0]).toMatch(/^# OKF knowledge bundles available \(opencode-okf-context v[\d.]+\)$/);
    expect(lines.at(-1)).toBe(""); // ends with exactly one newline
    expect(m).not.toContain("## kb");
    expect(m).not.toContain("Trigger the okf_*"); // did not fit whole → dropped, not sliced
  });

  test("untyped concepts are not inlined (same guard as the L1 index)", () => {
    const b = makeBundle("kb", 2);
    b.concepts.get("tables/c01")!.type = undefined;
    const m = renderManifest([b], disclosure());
    expect(m).toContain("## kb (2 concepts)");
    expect(m).toContain("- c00 [Table]");
    expect(m).not.toContain("- c01");
  });

  test("the 40-concept fixture inlines under the default budget and summarizes the tail", async () => {
    const { discoverBundles } = await import("../src/discovery.js");
    const bundles = await discoverBundles({
      projectRoot: resolve(PROJECT, "fixtures/unload-bundle"),
      scan: true,
      maxDepth: 4,
      configured: [],
    });
    const m = renderManifest(bundles, disclosure());
    expect(m).toContain("## unload-bundle (40 concepts");
    // Alphabetical by leaf name: metrics are not hidden behind glossary/, reference/, …
    expect(m).toContain("active_customers");
    expect(m.indexOf("- active_customers")).toBeLessThan(m.indexOf("- gross_margin"));
    expect(m).toContain("more concepts → okf_list");
    expect(m.length).toBeLessThanOrEqual(DEFAULT_CONFIG.disclosure.maxManifestChars);
  });
});

// ---------- Part 2: E2E hit-rate (opt-in, real LLM) ----------

/**
 * Run one natural-language query through `opencode run --format json` in this
 * project and return the okf_* tool calls the model made.
 * Each invocation gets a fresh session (no --session/--continue) so history
 * never leaks between cases.
 */
async function runQuery(
  query: string,
  _sessionID: string,
): Promise<{ okfTools: string[]; anyTools: string[]; text: string }> {
  const proc = Bun.spawn(
    ["opencode", "run", "--format", "json", query],
    { cwd: PROJECT, stdout: "pipe", stderr: "pipe" },
  );
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exit = await proc.exited;
  if (exit !== 0) {
    throw new Error(`opencode run failed (exit ${exit}): ${stderr.slice(0, 300)}`);
  }
  const okfTools: string[] = [];
  const anyTools: string[] = [];
  let text = "";
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let ev: any;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === "tool_use") {
      const name = ev.part?.tool ?? "";
      anyTools.push(name);
      if (name.startsWith("okf_")) okfTools.push(name);
    }
    if (ev.type === "text") text += ev.part?.text ?? "";
  }
  return { okfTools, anyTools, text };
}

/** A single hit-rate case: the natural-language prompt + what should trigger. */
interface TriggerCase {
  id: string;
  prompt: string;
  /** Set to null to assert the model does NOT reach for okf tools. */
  expectOkf: boolean;
}

// Queries mirror the documented trigger scenarios (reactive / proactive / negative).
const CASES: TriggerCase[] = [
  { id: "reactive-zh-metric", prompt: "我想了解 active_customers 这个指标是怎么定义的", expectOkf: true },
  { id: "reactive-zh-term", prompt: "什么是 customer churn？给我讲讲", expectOkf: true },
  { id: "reactive-en-def", prompt: "How is gross margin defined?", expectOkf: true },
  { id: "proactive-code", prompt: "Write a SQL query to compute MRR. Look up the definition first if it exists in the knowledge base.", expectOkf: true },
  { id: "reactive-en-table", prompt: "What columns does the orders table have?", expectOkf: true },
  { id: "negative-unrelated", prompt: "What is the capital of France?", expectOkf: false },
];

describe("E2E okf hit-rate (OKF_TRIGGER_E2E=1)", () => {
  // Each case is a real LLM round-trip (10-30s); 6 cases need minutes.
  test(
    "runs the query set and reports per-case okf trigger + aggregate rate",
    async () => {
    if (!E2E) {
      console.log("[skip] set OKF_TRIGGER_E2E=1 to run the live opencode hit-rate test");
      return;
    }
    expect(E2E, "E2E requires OKF_TRIGGER_E2E=1").toBe(true);
    const results: Array<{ id: string; okf: string[]; expected: boolean; hit: boolean }> = [];
    for (const c of CASES) {
      // Fresh session per case so history never leaks between queries.
      const sid = `hit-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const { okfTools } = await runQuery(c.prompt, sid);
      const hit = c.expectOkf ? okfTools.length > 0 : okfTools.length === 0;
      results.push({ id: c.id, okf: okfTools, expected: c.expectOkf, hit });
      console.log(
        `[hit] ${c.id.padEnd(18)} expected=${c.expectOkf ? "okf" : "none"} got=${okfTools.length ? okfTools.join(",") : "(none)"} ${hit ? "✓" : "✗"}`,
      );
    }
    const expectedTrue = results.filter((r) => r.expected).length;
    const hitTrue = results.filter((r) => r.expected && r.hit).length;
    const hitFalse = results.filter((r) => !r.expected && r.hit).length;
    const rate = expectedTrue > 0 ? hitTrue / expectedTrue : 1;
    console.log(`\n=== hit-rate: ${hitTrue}/${expectedTrue} positive + ${hitFalse}/${results.length - expectedTrue} negative ===`);
    console.log(`=== aggregate positive trigger rate: ${(rate * 100).toFixed(0)}% ===\n`);

    // Hard gates: all expected-positive cases must trigger, all negatives must not.
    for (const r of results) {
      expect(r.hit, `case ${r.id}: expected ${r.expected ? "okf trigger" : "no okf trigger"} but got ${r.okf.join(",") || "(none)"}`).toBe(true);
    }
    // And a global floor: at least 4/5 positive cases must trigger.
    expect(rate).toBeGreaterThanOrEqual(0.8);
  },
  600_000, // 10 min ceiling for 6 live LLM round-trips
  );
});

describe("prompt trigger metadata", () => {
  test("E2E suite is opt-in (skipped unless OKF_TRIGGER_E2E=1)", () => {
    // Keeps the default `bun test` run fast and free.
    expect(E2E).toBe(process.env.OKF_TRIGGER_E2E === "1");
  });
});
