/**
 * Host-agnostic runtime: everything bound to one project directory + config + state
 * that every host shares — the discovery loader (remote sync + scan + configured
 * bundles) with lazy caching, `loadBundles` (re-discovers when a concurrent okf_write
 * marked the cache stale), and the debug line format for transform counts.
 *
 * Hosts wire it to their own hook surface: opencode (index.ts) calls `loadBundles`
 * from its 1.x/2.x hooks; DSH (dsh/index.ts) from its Cordis listeners. The state
 * instance is the host's choice — the 1.x singleton, one per project directory under
 * 2.x, one per agent working directory under DSH.
 */
import { resolve } from "node:path";
import type { OkfConfig } from "./config.js";
import { discoverBundles } from "./discovery.js";
import { remoteBundleEntries, syncRemotes, syncWarnLine } from "./sync.js";
import type { PluginState } from "./state.js";
import type { Bundle } from "./types.js";

/** Counts one transform pass reports (messages.ts `TransformCounts`, or a subset). */
export interface TransformCountLike {
  deduped: number;
  unloaded: number;
  nudged: boolean | number;
}

export interface OkfRuntime {
  readonly directory: string;
  readonly cfg: OkfConfig;
  readonly st: PluginState;
  /** Load bundles; re-discover if a concurrent okf_write marked the cache stale meanwhile. */
  loadBundles(): Promise<Bundle[]>;
  /** `[tag] deduped=… unloaded=… nudged=…` on stderr when debug is on and something changed. */
  logTransform(result: TransformCountLike): void;
  /** One debug line on stderr (`[tag] …`), only when debug is on. */
  log(line: string): void;
}

/**
 * Build the shared runtime for one directory. `tag` prefixes the stderr debug lines so a
 * user can tell which host's plugin emitted them (opencode-okf / dsh-plugin-okf-context).
 */
export function createOkfRuntime(
  directory: string,
  cfg: OkfConfig,
  st: PluginState,
  tag = "opencode-okf",
): OkfRuntime {
  function log(line: string): void {
    if (!cfg.debug) return;
    // eslint-disable-next-line no-console
    console.error(`[${tag}] ${line}`);
  }

  // Discovery loader: discovers bundles (remote-synced + scan + configured) and caches them.
  async function discover(): Promise<Bundle[]> {
    if (!cfg.enabled) {
      st.setBundles([]);
      return [];
    }
    const configured: Array<{ path: string; name?: string; origin?: "config" | "remote" }> =
      cfg.bundles.map((b) => ({
        path: resolve(directory, b.path),
        name: b.name,
      }));
    // Remote knowledge sources: sync (clone/update, network failures degrade to the
    // shared cache) and register the bundle roots found inside the checkout.
    if (cfg.remotes.length > 0) {
      const results = await syncRemotes(cfg.remotes, "always", undefined, directory);
      for (const r of results) {
        if (r.status === "cached" || r.status === "failed") {
          // eslint-disable-next-line no-console
          console.error(syncWarnLine(r));
        }
      }
      configured.push(...(await remoteBundleEntries(results)));
    }
    const bundles = await discoverBundles({
      projectRoot: directory,
      scan: cfg.scan.enabled,
      maxDepth: cfg.scan.maxDepth,
      configured,
    });
    st.setBundles(bundles);
    return bundles;
  }
  // Register the loader so any hook/tool can trigger lazy discovery via the state.
  st.setLoader(discover);

  /** Load bundles; re-discover if a concurrent okf_write marked the cache stale meanwhile. */
  async function loadBundles(): Promise<Bundle[]> {
    const bundles = await st.ensureLoaded();
    if (bundles.length === 0 || st.isLoaded) return bundles;
    return st.ensureLoaded();
  }

  function logTransform(result: TransformCountLike): void {
    if (result.deduped || result.unloaded || result.nudged) {
      log(`deduped=${result.deduped} unloaded=${result.unloaded} nudged=${result.nudged}`);
    }
  }

  return { directory, cfg, st, loadBundles, logTransform, log };
}
