/**
 * Drift gate for the 256K-window default tuning (see README "Configuration").
 *
 * These values are a product decision, not an implementation detail: unload now holds
 * concepts longer (reloading costs a full re-read + a tool round-trip) and the nudge only
 * fires when retained knowledge is genuinely large. Changing them is intentional only
 * with an explicit rationale — update this test in the same commit.
 */
import { test, expect, describe } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_CONFIG, stripJsonc } from "../src/config.js";

const ROOT = join(import.meta.dir, "..");

/** Sections of the config that carry defaults and are documented everywhere as such. */
const SECTIONS = ["enabled", "scan", "disclosure", "unload", "nudge", "write", "debug"] as const;

test("256K-window defaults: unload after 4 turns, keep 2 recent, nudge at 25000 chars", () => {
  expect(DEFAULT_CONFIG.unload.afterTurns).toBe(4);
  expect(DEFAULT_CONFIG.unload.keepRecent).toBe(2);
  expect(DEFAULT_CONFIG.nudge.threshold).toBe(25000);
  // Unchanged basics the tuning must not accidentally regress.
  expect(DEFAULT_CONFIG.unload.enabled).toBe(true);
  expect(DEFAULT_CONFIG.nudge.frequency).toBe(3);
  expect(DEFAULT_CONFIG.write.enabled).toBe(true);
});

test("L0 defaults: the index is inlined (4000-char cap, 30 concepts per bundle)", () => {
  // A counts-only manifest gives the model nothing to match a task's domain nouns
  // against, so it never consulted the bundles unless told to. The index costs ~1000
  // tokens at the cap — negligible on the 256K windows the unload tuning targets.
  expect(DEFAULT_CONFIG.disclosure.injectManifest).toBe(true);
  expect(DEFAULT_CONFIG.disclosure.inlineIndex).toBe(true);
  expect(DEFAULT_CONFIG.disclosure.maxManifestChars).toBe(4000);
  expect(DEFAULT_CONFIG.disclosure.maxIndexConcepts).toBe(30);
});

/**
 * Drift gates. The defaults live in three places that are edited by hand — DEFAULT_CONFIG,
 * the JSON Schema editors validate against, and the config sample in every README. Nothing
 * tied them together: the README promised an inlined L0 index for six versions while the
 * code shipped counts only, and a default change meant updating six files by memory.
 */
describe("default drift gates", () => {
  /** Recursively assert that every key present in `actual` equals the default. */
  function expectMatchesDefaults(actual: unknown, path: string[] = []): void {
    const expected = path.reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], DEFAULT_CONFIG);
    if (actual && typeof actual === "object" && !Array.isArray(actual)) {
      for (const [k, v] of Object.entries(actual as Record<string, unknown>)) expectMatchesDefaults(v, [...path, k]);
      return;
    }
    expect(actual, `${path.join(".")} differs from DEFAULT_CONFIG`).toEqual(expected);
  }

  test("okf.schema.json: every default key exists with the same default, and no stale keys", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const schema = JSON.parse(await readFile(join(ROOT, "okf.schema.json"), "utf8")) as {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      properties: Record<string, { default?: any; properties?: Record<string, { default?: any }> }>;
    };
    for (const section of SECTIONS) {
      const def = (DEFAULT_CONFIG as Record<string, any>)[section];
      const prop = schema.properties[section];
      expect(prop, `schema is missing "${section}"`).toBeDefined();
      if (def && typeof def === "object") {
        for (const [key, value] of Object.entries(def)) {
          const sub = prop.properties?.[key];
          expect(sub, `schema is missing "${section}.${key}"`).toBeDefined();
          if (sub?.default !== undefined) expect(sub.default, `schema default of ${section}.${key}`).toEqual(value);
        }
        for (const key of Object.keys(prop.properties ?? {})) {
          expect(def[key], `schema has a stale key ${section}.${key}`).toBeDefined();
        }
      } else if (prop.default !== undefined) {
        expect(prop.default, `schema default of ${section}`).toEqual(def);
      }
    }
  });

  for (const readme of ["README.md", "README.zh-CN.md", "packages/dsh-plugin-okf-context/README.md", "packages/dsh-plugin-okf-context/README.zh-CN.md"]) {
    test(`${readme}: the config sample documents the real defaults`, async () => {
      const md = await readFile(join(ROOT, readme), "utf8");
      const blocks = [...md.matchAll(/```jsonc\n([\s\S]*?)\n```/g)].map((m) => m[1]!);
      const block = blocks.find((b) => b.includes('"disclosure"'));
      expect(block, "no ```jsonc config block with a disclosure section").toBeDefined();
      const sample = JSON.parse(stripJsonc(block!)) as Record<string, unknown>;
      for (const section of SECTIONS) {
        expect(sample[section], `sample is missing "${section}"`).toBeDefined();
        expectMatchesDefaults(sample[section], [section]);
      }
    });
  }
});
