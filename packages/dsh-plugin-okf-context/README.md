# dsh-plugin-okf-context

English | [简体中文](./README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

A [DSH (DeepSeek Harness)](https://www.npmjs.com/package/@deepseek-ai/dsh) plugin that gives [OKF (Open Knowledge Format)](https://github.com/GoogleCloudPlatform/knowledge-catalog) knowledge bundles **progressive disclosure** and **use-and-unload** semantics — so an agent can read a whole knowledge base without permanently bloating its context window.

It is the DSH edition of [`opencode-okf-context`](https://github.com/likai-hust/opencode-okf-context): the same 7 tools, the same L0 manifest, the same unload/dedup/nudge logic, built from the same source tree (the shared core plus a thin DSH adapter in `src/dsh/`). The opencode edition's README documents the model in depth; this page covers what you need to run it under DSH.

> **Not a memory plugin.** This is a **knowledge-access** plugin: it reads *author-curated* OKF bundles. It does not record conversations or auto-generate memories.

## How it works

```
L0 manifest (always in the system prompt, capped at maxManifestChars — ~1000 tokens)
   bundle list + each bundle's index (titles + descriptions, up to maxIndexConcepts)
   + usage instructions
        │ okf_list
L1 index (on demand, small)
   sub-directory index, or the concepts beyond the manifest cap ("+N more")
        │ okf_read  /  okf_search
L2 full text (on demand, large, has a lifetime)
   the concept's full markdown enters context
        │ after N user turns (default 4)  ·  or  okf_unload
unload: full text → placeholder
   "[OKF] concept tables/customers auto-unloaded — ~700 chars freed.
    Summary retained: customers [BigQuery Table] — Customer master table…
    Call okf_read(id: \"tables/customers\", bundle: \"kb\") ONLY if you genuinely need the full text again."
```

| mechanism | what happens |
|---|---|
| **deterministic unload** | a loaded concept's `okf_read` output becomes a compact placeholder after enough turns, or on explicit `okf_unload`. No LLM call. Stale `okf_search` results age out the same way. |
| **deduplication** | the same concept read twice keeps only the latest full text; earlier reads collapse to a "deduplicated" placeholder. |
| **soft nudge** | when retained OKF content exceeds a threshold, a one-line reminder enters the next step as a plugin-sourced context message. |

Protection: the `keepRecent` most recent reads and `protectedConcepts` globs are never auto-unloaded; explicit `okf_unload` always wins.

### What differs from the opencode edition

opencode lets a plugin rewrite message history *on the way to the LLM* (nothing is ever stored). DSH has no such outbound-only hook: everything the model sees must be in the session log. So **unload is surface shadowing**:

- At every agent step the shared unload pass runs on a view of the session surface. For each result to release, the plugin **appends** a new `tool/result` event carrying the placeholder with `surfaceOp: { op: "replace", startSeq, endSeq }` — the same mechanism DSH's own compaction pruner uses, validated by the session store (a replacement may change only the content).
- **No existing row is ever edited.** The original `okf_read` output stays in the session log at full length; the model just sees the placeholder from then on.
- The shadowing is **durable**: it survives `--session-id` resume and is visible in the stored session (append-only history). This is the documented semantic difference from the opencode edition's ephemeral rewrite.
- The nudge is a logged user message with source kind `okf-context` (DSH requires model-visible content to be logged); it never counts as a user turn.

## Tools

| tool | args | returns |
|---|---|---|
| `okf_list` | `bundle?`, `path?` | a bundle / sub-directory index (titles + descriptions only) |
| `okf_read` | `id` or `ids: [...]`, `bundle?` | the full concept markdown (one, or a batch loaded as a unit) + outgoing/incoming reference metadata + a footer reminding the model to unload when done |
| `okf_search` | `query`, `bundle?`, `maxResults?` | searches metadata first (title/description/tags), body only as a fallback; returns concise refs + a snippet, never full bodies |
| `okf_write` | `id`, `type?`, `title?`, `description?`, `tags?`, `body?`, `bundle?`, `mode?` | creates / updates / deletes a concept. `update` (default) changes only passed fields; `delete` removes the file, its `index.md` entry, and logs it |
| `okf_validate` | `id?` or `all: true`, `bundle?` | read-only validation report; each issue comes with a ready-to-run `okf_write(...)` fix command |
| `okf_unload` | `id?` or `all: true`, `bundle?` | marks concept(s) for immediate unload (shadowed on the next step) |
| `okf_refs` | `id`, `bundle?` | a concept's reference graph (who links to it + what it links to), metadata only — no body loaded |

Tools are registered once per boot and dispatch on the calling agent's working directory — one config + bundle cache per directory, like the opencode 2.x edition.

## Install

**From the DSH app:** open the sidebar **Plugins** page → **Add plugin** → enter the package name `dsh-plugin-okf-context` → install, then **Enable now**. It is installed into the profile you are running.

**From the CLI** — add the bundle to a profile (forwards to `pnpm add` in the profile directory and registers the bundle):

```bash
dsh plugin --profile <name> add dsh-plugin-okf-context
```

From a local checkout instead of npm (the **Add plugin** dialog also accepts a local directory):

```bash
dsh plugin --profile <name> add /abs/path/to/opencode-okf-context/packages/dsh-plugin-okf-context
```

Verify with `debug: true` (see below) — the plugin logs to stderr on every tool call and every release pass:

```bash
dsh --profile <name> --json "okf_list the bundles" 2>&1 | grep dsh-plugin-okf-context
# [dsh-plugin-okf-context] okf_list -> 812 chars
```

> **Compatibility:** `engines.dsh` is `>=0.3.0-rc.4 <0.5.0` — built against DSH `0.3.0-rc.4` and verified live on `0.4.0-rc.1` (the 0.4.0 type-map move is types-only; compiled plugins keep running). The `@deepseek-ai/*` packages are peerDependencies provided by the harness; Node ≥ 24.22.3. DSH checks the range before downloading. The plugin loads through the bundle's `cordis.patch.yml` (one row, id `okf-context`); rows you add to a profile's own patch file can target that id to override its config. The package name follows the community `dsh-plugin-<name>` convention.

## Configuration

Layered (deep-merged; later layers override earlier): `~/.agents/okf.jsonc` (shared cross-agent layer — one file configures opencode, DSH, the CLI) → `$DSH_HOME/okf.jsonc` (default `~/.dsh/okf.jsonc`) → `<project>/.agents/okf.jsonc` → `<project>/.dsh/okf.jsonc` → the plugin row's `config`. Same schema as the opencode edition ([`okf.schema.json`](../../okf.schema.json)).

```jsonc
// .dsh/okf.jsonc
{
  "enabled": true,
  "scan":   { "enabled": true, "maxDepth": 4 },
  "bundles": [{ "path": "docs/knowledge", "name": "project-kb" }],
  "remotes": [{ "url": "https://git.example.com/team/wiki-kb.git", "name": "team-wiki" }],
  // L0: the index is inlined so the model can match a task's domain nouns on turn 1 —
  // a counts-only manifest (inlineIndex: false) never moved models to consult the bundles.
  "disclosure": { "injectManifest": true, "maxManifestChars": 4000, "inlineIndex": true, "maxIndexConcepts": 30 },
  "unload": {
    "afterTurns": 4,          // unload after 4 user turns (tuned for large context windows)
    "keepRecent": 2,          // never auto-unload the 2 most recent reads
    "placeholder": "description"
  },
  "nudge":   { "threshold": 25000, "frequency": 3, "force": "soft" },
  "write":   { "enabled": true, "updateIndex": true, "appendLog": true },
  "protectedConcepts": ["tables/*"],
  "debug": false
}
```

Bundles are discovered the same way as under opencode: auto-scan of the working directory (an `index.md` with `okf_version`, or `index.md`/`log.md` plus typed concepts) and explicit `bundles` paths. **Remote knowledge sources** (`remotes`, git) are cloned into the shared cache (`~/.cache/opencode-okf/remotes/…`, override `$OKF_REMOTE_CACHE`) and are **read-only**: `okf_write` refuses them, because the next sync would overwrite local edits. Auth tokens are read from the environment (`"auth": "env:VARNAME"`), never from okf.jsonc.

### Debug

With `"debug": true` the plugin writes one line per tool call and one per release pass to stderr (never to the model):

```
[dsh-plugin-okf-context] okf_read -> 700 chars
[dsh-plugin-okf-context] deduped=0 unloaded=1 nudged=false shadowed=1 freed=361 chars
```

`shadowed=N` is the number of replacement events appended in that step; `freed` the characters they removed from the model's view.

## Development

The package lives in the `opencode-okf-context` monorepo (`packages/dsh-plugin-okf-context`, sources in `src/dsh/`):

```bash
bun install
bun run build:dsh                      # tsup -> packages/dsh-plugin-okf-context/lib/index.js
bun test tests/dsh.test.ts             # adapter tests (surface fold, tools parity, remote write guard)
bunx tsc --noEmit
```

A live end-to-end run needs an isolated `DSH_HOME` so the real `~/.dsh` is untouched:

```bash
export DSH_HOME=$(mktemp -d) DSH_TELEMETRY_DISABLED=1
dsh plugin --profile headless add "$PWD/packages/dsh-plugin-okf-context"
cd <project with an OKF bundle + .dsh/okf.jsonc>   # e.g. unload.afterTurns: 1, debug: true
dsh --profile headless --json "okf_read tables/orders in bundle kb"   # note the sessionId
dsh --profile headless --session-id <id> "…"                         # next turn: shadowed=1 on stderr
```

The stored log (`$DSH_HOME/sessions/<cwd>/session-*/session.v4.jsonl.zstd`) keeps the original `tool/result` rows at full length, followed by the replacement rows (`surfaceOp.op === "replace"`).

## License

MIT
