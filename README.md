# opencode-okf-context

English | [简体中文](./README.zh-CN.md)

[![npm version](https://img.shields.io/npm/v/opencode-okf-context)](https://www.npmjs.com/package/opencode-okf-context) [![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

An [OpenCode](https://opencode.ai) plugin that gives [OKF (Open Knowledge Format)](https://github.com/GoogleCloudPlatform/knowledge-catalog) knowledge bundles **progressive disclosure** and **use-and-unload** semantics — so an agent can read a whole knowledge base without permanently bloating its context window.

Inspired by [DCP](https://github.com/Opencode-DCP/opencode-dynamic-context-pruning): like DCP it rewrites message history only *on the way to the LLM* and never mutates the real session. But instead of LLM-summarized pruning, it exploits OKF's native structure (YAML `description`, `index.md`) for **deterministic, zero-extra-token** disclosure and unloading.

> **Not a memory plugin.** This is a **knowledge-access** plugin: it reads *author-curated* OKF bundles, cheaply querying a large knowledge base without permanently occupying context. It does **not** record conversations or auto-generate memories — for that, use a memory plugin (e.g. `echoes-vault-opencode`).

## How it works

```
L0 manifest (always in system prompt, capped at maxManifestChars — ~1000 tokens)
   bundle list + each bundle's index (titles + descriptions, up to maxIndexConcepts)
   + usage instructions
        │ okf_list
L1 index (on demand, small) ─────────────────────────────┐
   sub-directory index, or the concepts beyond the manifest cap ("+N more")
        │ okf_read  /  okf_search
L2 full text (on demand, large, has a lifetime)
   the concept's full markdown enters context
        │ after N user turns (default 4)  ·  or  okf_unload
unload: full text → placeholder
   "[OKF] concept tables/customers unloaded — ~3.2k chars freed.
    Summary retained: customers [BigQuery Table] — Customer master table…
    Reload with okf_read(id: \"tables/customers\")."
```

Three mechanisms:

| mechanism | what happens |
|---|---|
| **deterministic unload** | a loaded concept's `okf_read` output becomes a compact placeholder (title + type + description) after enough turns, or on explicit `okf_unload`. No LLM call. Stale `okf_search` results age out the same way (the most recent search is kept). |
| **deduplication** | the same concept read twice keeps only the latest full text; earlier reads collapse to a "deduplicated" placeholder. Repeated searches for the same term keep only the latest results. |
| **soft nudge** | when retained OKF content exceeds a threshold, a one-line reminder is anchored onto the last user message (never a new message). |

Protection: the `keepRecent` most recent reads and `protectedConcepts` globs are never auto-unloaded; explicit `okf_unload` always wins. All rewriting is outbound-only — the real history is never mutated.

## Tools

| tool | args | returns |
|---|---|---|
| `okf_list` | `bundle?`, `path?` | a bundle / sub-directory index (titles + descriptions only) |
| `okf_read` | `id` or `ids: [...]`, `bundle?` | the full concept markdown (one, or a batch loaded as a unit) + outgoing/incoming reference metadata + a footer reminding the model to unload when done |
| `okf_search` | `query`, `bundle?`, `maxResults?` | searches metadata first (title/description/tags), body only as a fallback; returns concise refs + a snippet, never full bodies |
| `okf_write` | `id`, `type?`, `title?`, `description?`, `tags?`, `body?`, `bundle?`, `mode?` | creates / updates / deletes a concept. `update` (default) changes only passed fields; `delete` removes the file, its `index.md` entry, and logs it |
| `okf_validate` | `id?` or `all: true`, `bundle?` | read-only validation report (concept-level; `all:true` adds bundle-level); each issue comes with a ready-to-run `okf_write(...)` fix command |
| `okf_unload` | `id?` or `all: true`, `bundle?` | marks concept(s) for immediate unload |
| `okf_refs` | `id`, `bundle?` | a concept's reference graph (who links to it + what it links to), metadata only — no body loaded. Use for impact analysis ("who depends on this table?") |

`okf_validate` checks each concept against OKF rules and emits a fix command per issue — it never writes files; run the `okf_write` commands it suggests:

```
✓ Validated 3 concept(s) in bundle "demo": 1 valid, 2 with issues (1 error, 3 warnings).

▶ tables/bad_type  (bundle: demo, 2 issues)
  ✗ [error] type: `type` is missing or empty. The OKF spec requires `type` …
    → fix: okf_write(id: "tables/bad_type", bundle: "demo", mode: "update", type: "<your type, …>")
```

Checks: frontmatter `type`/`title`/`description`/`tags` + body (concept-level); `okf_version`, `log.md`, and broken cross-links (bundle-level, via `all:true`). Malformed YAML in a concept no longer breaks discovery — it loads with empty frontmatter and surfaces as a `yaml-error`.

## CLI: `okf` (other agents, humans, CI)

The package also ships a standalone **`okf`** binary — the same operations as the tools above, for environments the plugin can't reach: other coding agents (via their shell tool), humans, and CI.

> **Plugin install ≠ CLI on PATH.** `opencode plugin …` only fetches the plugin entry — it does not run npm's bin linking. The CLI comes from an npm install of the same package: `npm install -g opencode-okf-context` (or one-off `npx -p opencode-okf-context okf …`). Keep plugin and CLI on the same version; `okf version` self-reports which build you have.

```bash
okf list                                     # browse a bundle index
okf search customer churn                    # metadata-first search
okf read tables/customers                    # full text
okf read reference/api_schema --section Authentication --max-chars 2000
okf validate --all                           # repo gate: exit 1 on validation errors
okf manifest                                 # rule-file snippet for non-opencode agents
```

- **Read intake control** is the CLI's context lever (there is no auto-unload outside opencode): `--fields` (metadata only), `--section <heading>`, `--max-chars <n>` — load less instead of unload later.
- **Read-only by default**: `write`/`update`/`delete` require `--write` (or `write.enabled: true` in `.okf.jsonc`). Pass long bodies via `--body-file <path|->` (stdin).
- Config: `<project>/.okf.jsonc` (same schema as the plugin config); `--root <path>` targets a bundle directly, `--bundle <name>` picks one.
- Exit codes `0`/`1`/`2` (ok / error / usage) — CI-friendly.

## Install

Published on [npm](https://www.npmjs.com/package/opencode-okf-context) as `opencode-okf-context`:

```bash
opencode plugin add opencode-okf-context@latest        # opencode 2.x
opencode plugin opencode-okf-context@latest --global   # opencode 1.x
```

or add it to `~/.config/opencode/opencode.json` (either generation):

```json
{ "plugin": ["opencode-okf-context@latest"] }
```

Verify the 7 tools registered:

```bash
# opencode 1.x
opencode debug agent build | grep okf   # -> okf_list/read/search/write/validate/unload/refs: true
# opencode 2.x (no `debug agent build`): the plugin loads and reports no failure
opencode run --standalone --print-logs --log-level info "list my okf bundles" 2>&1 \
  | grep -iE 'loading plugin.*okf|failed to load plugin.*okf'
```

> **Compatibility:** one build loads on both opencode 1.x and 2.x — the module default export is `{ id, setup, server }` (2.x calls `setup`, 1.x calls `server`). opencode 2.x rejects the 1.x function-style export with `Expected object at ["default"]`, so **versions ≤ 0.3.0 do not load on opencode 2.x** — upgrade. On 2.x, a *local* checkout listed in `plugin: [...]` must be the package **directory** (a single-file path is rejected: "configured plugin path must be a directory").

> **Package name:** there's a separate community `opencode-okf` package for *authoring & validating* OKF bundles. This plugin (`opencode-okf-context`) is complementary — it handles *reading & context management*. Both install together without conflict.

## Configuration

Layered (deep-merged; later layers override earlier): `~/.agents/okf.jsonc` (shared cross-agent layer — one file configures opencode, DSH, the CLI) → `~/.config/opencode/okf.jsonc` → `$OPENCODE_CONFIG_DIR/okf.jsonc` → `<project>/.agents/okf.jsonc` → `<project>/.opencode/okf.jsonc` → plugin options in `opencode.json`. Full schema: [`okf.schema.json`](./okf.schema.json).

```jsonc
// .opencode/okf.jsonc
{
  "enabled": true,
  "scan":   { "enabled": true, "maxDepth": 4 },
  "bundles": [{ "path": "docs/knowledge", "name": "project-kb" }],
  "remotes": [{ "url": "https://git.example.com/team/wiki-kb.git", "name": "team-wiki" }],
  // L0: the index is inlined so the model can match a task's domain nouns on turn 1 —
  // a counts-only manifest (inlineIndex: false) never moved models to consult the bundles.
  // Degrades by whole lines; every bundle header is kept before any index line.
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

Auto-scan skips build/VCS directories (`node_modules`, `dist`, `.git`, …) and hidden directories — with four exceptions: **`.opencode`, `.claude`, `.agents`, and `.okf` are scanned**, so bundles placed there (e.g. `.opencode/skill/`, `.claude/skills/`, or the OKF convention of a `.okf/` bundle at the repository root) are discovered automatically. A bundle rooted at the hidden dir itself is named without the leading dot (`okf`, not `.okf`). Frontmatter tolerates CRLF line endings and a blank first line before the opening `---`.

### Remote knowledge sources (git)

`remotes` points at git-hosted knowledge bases — the team-distribution channel: the KB author pushes to git, every agent pulls. Before discovery, each remote is cloned/updated (`--depth 1` shallow + `reset --hard`) into a **shared cache** (`~/.cache/opencode-okf/remotes/<hash(url+ref)>`, override with `$OKF_REMOTE_CACHE`), and the OKF bundles found inside the checkout are registered like local ones — same L0/L1/L2 disclosure, same unload semantics.

```jsonc
"remotes": [
  { "url": "https://git.example.com/team/wiki-kb.git", "name": "team-wiki" },
  { "url": "https://git.example.com/team/glossary.git", "ref": "v1.2", "subdir": "kb" },
  { "url": "https://git.example.com/private/ops-kb.git", "auth": "env:GIT_TOKEN" }
]
```

- **Failures never break the session**: an unreachable origin degrades to the existing cache with a stderr warning; a first-clone failure just skips that remote.
- **Sync log**: every sync appends a line to `~/.cache/opencode-okf/sync.log` (override `$OKF_SYNC_LOG`) — status, duration, pulled commit, registered bundles — success included. Lines never contain the remote URL (ssh URLs embed `user@host`), only the display name and cache-dir hash; `debug: true` additionally mirrors them to stderr.
- **Read-only by design**: `okf_write` refuses remote bundles — the next sync would `reset --hard` local edits away. The git repo is the source of truth; this plugin stays a knowledge *access* layer, not a write-back sync.
- **Auth**: `auth: "env:VARNAME"` reads the token from the environment at sync time (GitLab/GitHub PAT style, `authUser` defaults to `oauth2`) — tokens never live in the committed okf.jsonc. ssh URLs use your ssh agent as-is.
- **Naming**: a repo with a single bundle takes `name` as-is; a multi-bundle repo registers one bundle per root, named `name/<leaf>`.
- **Self-repository aware**: configuring the current project's own git origin as a remote is detected (protocol/`git@`/`.git`-insensitive URL comparison) and skipped — no redundant clone, no duplicate bundle; `okf sync` reports it as `skipped`.
- **CLI parity**: `okf sync` force-updates all remotes (exit 1 if any fails — usable as a CI gate); other `okf` commands clone on first use and then work from the cache (`--sync` / `--no-sync` to override).

## Development

```bash
bun install
bun test            # 216 tests (incl. tests/v2.test.ts for the opencode 2.x adapter and tests/dsh.test.ts for the DSH adapter)
bunx tsc --noEmit   # type-check
```

The repo dogfoods itself via `.opencode/plugin/okf.ts` (re-exports `src/index.ts`) — running `opencode` here loads the plugin from source and auto-discovers `fixtures/sample-bundle`. See [AGENTS.md](./AGENTS.md) for the full architecture map.

## Build & publish

```bash
bun run build       # tsup bundles JS (yaml bundled) + tsc emits d.ts
npm publish         # npm login first
```

`@opencode-ai/plugin` is a peerDependency provided by the opencode runtime, so the package has zero external runtime dependencies. The opencode 2.x adapter (`src/v2.ts`) only imports *types* from `@opencode/plugin` (a devDependency), so nothing extra is bundled.

## Also: the DSH edition

The same core also runs as a plugin for [DSH (DeepSeek Harness)](https://www.npmjs.com/package/@deepseek-ai/dsh) — [`packages/dsh-plugin-okf-context`](./packages/dsh-plugin-okf-context) (`dsh-plugin-okf-context`, built with `bun run build:dsh`): the same 7 tools, the same L0 manifest, the same `okf.jsonc` schema (layers: `$DSH_HOME/okf.jsonc` → `<project>/.dsh/okf.jsonc` → plugin row config). One documented difference: DSH has no outbound-only hook, so unload there is **durable surface shadowing** — a replacement `tool/result` event is appended per released read (original rows are never edited; the shadowing survives a session resume). See the package's [README](./packages/dsh-plugin-okf-context/README.md) / [简体中文](./packages/dsh-plugin-okf-context/README.zh-CN.md).

```bash
dsh plugin --profile <name> add dsh-plugin-okf-context
```

## Scope / non-goals (v1)

- No LLM-generated summaries (OKF's `description` is the deterministic summary); only soft nudge.
- Validation covers concept- and bundle-level checks; cross-link *repair* is out of scope (belongs with `opencode-okf`).

## License

MIT
