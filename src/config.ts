/**
 * Layered configuration loading for opencode-okf.
 *
 * Lookup order (later layers override earlier, deep-merged):
 *   1. ~/.agents/okf.jsonc                     (shared cross-agent layer — read by every
 *                                              host, so one file configures opencode, DSH, …)
 *   2. ~/.config/opencode/okf.jsonc            (opencode-specific global)
 *   3. $OPENCODE_CONFIG_DIR/okf.jsonc          (if env set)
 *   4. <project>/.agents/okf.jsonc             (shared project layer)
 *   5. <project>/.opencode/okf.jsonc           (opencode-specific project layer)
 *   6. plugin options from opencode.json        (["opencode-okf", {...}])
 *
 * The final object is normalized to a fully-populated OkfConfig with defaults filled in.
 */
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface UnloadConfig {
  enabled: boolean;
  /** User turns after which a loaded concept is auto-unloaded (replaced by placeholder). */
  afterTurns: number;
  /** Always keep the N most recent okf_read outputs, never auto-unload them. */
  keepRecent: number;
  /** Placeholder verbosity: "description" (title+description) | "minimal" (just a ref). */
  placeholder: "description" | "minimal";
}

export interface NudgeConfig {
  enabled: boolean;
  /** Total chars of loaded-but-not-unloaded concepts above which a nudge is injected. */
  threshold: number;
  /** Inject the nudge at most once every N user messages (throttle). */
  frequency: number;
  /** "soft" suggests, "strong" would block (v1 only ships "soft"). */
  force: "soft" | "strong";
}

export interface WriteConfig {
  enabled: boolean;
  /** Add/update the entry in the parent directory's index.md when writing a concept. */
  updateIndex: boolean;
  /** Prepend an entry under today's ISO date heading to log.md. */
  appendLog: boolean;
}

export interface ScanConfig {
  enabled: boolean;
  maxDepth: number;
}

/**
 * A git-hosted knowledge source. Cloned/updated into a shared local cache before
 * discovery (see sync.ts); the bundle roots inside become configured bundles with
 * origin "remote" (write-protected — the next sync would clobber local edits).
 */
export interface RemoteSource {
  /** Git URL (https or ssh). `env:VARNAME`-style tokens never live here — see `auth`. */
  url: string;
  /** Branch or tag to track. Default: the remote's HEAD. */
  ref?: string;
  /** Bundle sub-directory inside the repo. Default: scan the whole checkout. */
  subdir?: string;
  /** Display name for the bundle(s). Default: repo basename minus .git. */
  name?: string;
  /** Credential spec "env:VARNAME" — the env var holds the token (https URLs only). */
  auth?: string;
  /** Username for https token auth. Default "oauth2" (works for GitLab & GitHub PATs). */
  authUser?: string;
  /** Set false to skip network sync and use the cache as-is (e.g. flaky intranet). */
  autoSync?: boolean;
}

export interface DisclosureConfig {
  injectManifest: boolean;
  /** Hard cap on the manifest length (chars). Degradation is by whole lines, never a mid-line slice. */
  maxManifestChars: number;
  /**
   * Inline each bundle's index (title — description per concept) into the L0 manifest.
   * The model can then match the domain nouns of a task against actual content on turn 1,
   * without an okf_list round-trip — a bare concept count gives it nothing to match on.
   */
  inlineIndex: boolean;
  /** Max concepts inlined per bundle; the rest are summarized as a "+N more" pointer. */
  maxIndexConcepts: number;
}

export interface OkfConfig {
  enabled: boolean;
  scan: ScanConfig;
  bundles: Array<{ path: string; name?: string }>;
  /** Git-hosted knowledge sources, synced to a shared cache before discovery. */
  remotes: RemoteSource[];
  disclosure: DisclosureConfig;
  unload: UnloadConfig;
  nudge: NudgeConfig;
  write: WriteConfig;
  protectedConcepts: string[];
  debug: boolean;
}

export const DEFAULT_CONFIG: OkfConfig = {
  enabled: true,
  scan: { enabled: true, maxDepth: 4 },
  bundles: [],
  remotes: [],
  // ~1000 tokens at the 4000-char cap — negligible on the 256K windows the unload tuning
  // below targets. Inlining the index is what makes proactive okf_* use possible: the
  // instructions alone (counts-only manifest) did not move models to consult the bundles.
  disclosure: { injectManifest: true, maxManifestChars: 4000, inlineIndex: true, maxIndexConcepts: 30 },
  // Tuned for large (256K-token) context windows: hold concepts a little longer before
  // unloading (reloading costs a full re-read + a tool round-trip), and only nudge when
  // retained knowledge is genuinely large. Tests pin these values (tests/defaults.test.ts).
  unload: {
    enabled: true,
    afterTurns: 4,
    keepRecent: 2,
    placeholder: "description",
  },
  nudge: { enabled: true, threshold: 25000, frequency: 3, force: "soft" },
  write: { enabled: true, updateIndex: true, appendLog: true },
  protectedConcepts: [],
  debug: false,
};

/** Test whether a path exists (resolves to boolean, never throws). */
async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/** Strip JSONC comments (single-line and block) before JSON.parse. */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  let strCh = "";
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 2;
        continue;
      }
      if (ch === strCh) inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      strCh = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Deep-merge a partial config over defaults (arrays replaced, not concatenated). */
export function mergeConfig(base: OkfConfig, override: unknown): OkfConfig {
  if (!override || typeof override !== "object") return base;
  const o = override as Record<string, unknown>;
  const merged: OkfConfig = JSON.parse(JSON.stringify(base));

  function set(target: Record<string, unknown>, src: Record<string, unknown>) {
    for (const [k, v] of Object.entries(src)) {
      if (v === null || v === undefined) continue;
      if (
        v &&
        typeof v === "object" &&
        !Array.isArray(v) &&
        typeof target[k] === "object" &&
        target[k] !== null &&
        !Array.isArray(target[k])
      ) {
        set(target[k] as Record<string, unknown>, v as Record<string, unknown>);
      } else {
        target[k] = v;
      }
    }
  }

  set(merged as unknown as Record<string, unknown>, o);
  return merged;
}

/**
 * The shared cross-agent config layers under `<home>/.agents/` — read by every host
 * (opencode, DSH, the CLI) so one file configures all agents. Host-specific layers
 * override them at the same level.
 */
export function sharedHomeConfigPaths(home: string = homedir()): string[] {
  return [join(home, ".agents", "okf.jsonc"), join(home, ".agents", "okf.json")];
}

/** The shared cross-agent config layers under `<project>/.agents/`. */
function sharedProjectConfigPaths(projectDir: string): string[] {
  return [join(projectDir, ".agents", "okf.jsonc"), join(projectDir, ".agents", "okf.json")];
}

/** Candidate config file paths, in load order (low → high precedence). */
export function configPaths(projectDir: string): string[] {
  const paths: string[] = [];
  paths.push(...sharedHomeConfigPaths());
  const home = homedir();
  paths.push(join(home, ".config", "opencode", "okf.jsonc"));
  paths.push(join(home, ".config", "opencode", "okf.json"));
  const envDir = process.env.OPENCODE_CONFIG_DIR;
  if (envDir) {
    paths.push(join(envDir, "okf.jsonc"));
    paths.push(join(envDir, "okf.json"));
  }
  paths.push(...sharedProjectConfigPaths(projectDir));
  paths.push(join(projectDir, ".opencode", "okf.jsonc"));
  paths.push(join(projectDir, ".opencode", "okf.json"));
  return paths;
}

/**
 * Load + merge the config layers at `paths` (low → high precedence), then `options` on
 * top. Missing files are ignored, malformed layers are skipped. Hosts other than
 * opencode (DSH) pass their own path list — see `dshConfigPaths` in dsh/index.ts.
 */
export async function loadConfigFromPaths(
  paths: string[],
  options: Record<string, unknown> = {},
): Promise<OkfConfig> {
  let cfg = DEFAULT_CONFIG;
  for (const p of paths) {
    try {
      if (!(await exists(p))) continue;
      const raw = await readFile(p, "utf8");
      const parsed = JSON.parse(stripJsonc(raw));
      cfg = mergeConfig(cfg, parsed);
    } catch {
      /* malformed layer: skip */
    }
  }
  // Plugin options from opencode.json take the highest precedence.
  cfg = mergeConfig(cfg, options);
  return cfg;
}

/** Load + merge all config layers. Missing files are ignored. */
export async function loadConfig(
  projectDir: string,
  options: Record<string, unknown> = {},
): Promise<OkfConfig> {
  return loadConfigFromPaths(configPaths(projectDir), options);
}

/**
 * Config for the `okf` CLI. The host-layered paths (~/.config/opencode, ~/.agents at the
 * HOME level, .opencode/, $DSH_HOME) do not apply outside the plugin — the CLI reads the
 * PROJECT-local layers only, so the same knowledge bundle config can live next to the
 * bundle and CI runs stay deterministic:
 *   1. <project>/.agents/okf.jsonc   (shared cross-agent project layer)
 *   2. <project>/.okf.jsonc          (CLI's own file)
 *
 * The CLI is READ-ONLY by default regardless of DEFAULT_CONFIG: writes must be enabled
 * either by an explicit `write.enabled: true` in ANY of those layers or by the --write
 * flag (the caller applies the flag on top of writeExplicitlyEnabled).
 */
export async function loadCliConfig(
  projectDir: string,
): Promise<{ cfg: OkfConfig; writeExplicitlyEnabled: boolean }> {
  let cfg = DEFAULT_CONFIG;
  let writeExplicitlyEnabled = false;
  const layers = [
    ...sharedProjectConfigPaths(projectDir),
    join(projectDir, ".okf.jsonc"),
    join(projectDir, ".okf.json"),
  ];
  for (const p of layers) {
    try {
      if (!(await exists(p))) continue;
      const fileJson = JSON.parse(stripJsonc(await readFile(p, "utf8")));
      cfg = mergeConfig(cfg, fileJson);
      const w = fileJson.write;
      if (w && typeof w === "object" && (w as Record<string, unknown>).enabled === true) {
        writeExplicitlyEnabled = true;
      }
    } catch {
      /* malformed layer: skip */
    }
  }
  cfg = mergeConfig(cfg, { write: { enabled: writeExplicitlyEnabled } });
  return { cfg, writeExplicitlyEnabled };
}
