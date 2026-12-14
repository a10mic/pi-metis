# pi-metis

A closed-loop, git-anchored, decay-aware self-improving memory and skill extension for [Pi](https://github.com/earendil-works/pi) (`packages/coding-agent`).

Instead of appending unbounded markdown reflections, `pi-metis` treats learned rules and skills as **hypotheses** backed by SQLite (`node:sqlite` + FTS5), deterministic `fail -> edit -> pass` causal attribution, blob-hash + git-diff staleness checks, confidence decay, and central LLM tools.

## Features

- **Causal Attribution (`observer.ts`):** Captures verified `fail -> edit -> pass` episodes (with secret-scanned `diff_excerpt` hunks) from `tool_result` events, plus `turn_reflection` episodes on unsaved turn errors, deterministic rework (`edit -> short reply -> edit`), and multi-turn `session_compact` / `session_shutdown` flushes (skipping redundant reflection/distillation when the LLM already saved memory).
- **Two-Tier Memory (`store.ts`, `skills.ts`):** Per-project SQLite (`<project-hash>.sqlite`) and skills alongside `global.sqlite` and `skills/global/` for cross-project preferences and workflows.
- **Central LLM Tools (`index.ts`):**
  - `metis_remember(content, scope_glob?, watched_files?, pinned?, tier?, replace_id?, reason?)` — save or refine rules, conventions, and standing preferences (`project` or `global`, preserving `superseded_by` history).
  - `metis_recall(query?, scope?, include_stale?)` — search active/stale rules via FTS5 or file scope across project and global stores.
  - `metis_forget(id, reason?)` — archive outdated rules with an optional reason.
  - `metis_verify_rule(id, still_valid)` — re-anchor stale rules to the current `git HEAD` and `file_hashes`, or archive them.
  - `metis_skill_manage(action, name?, description?, content?, verify_cmd?, watched_files?, tier?, old_text?, new_text?)` — create, patch, read, list, verify (`verify_cmd`), or delete reusable `SKILL.md` workflows (15 KB cap, secret-scanned).
  - `metis_session_search(query, current_project_only?, limit?)` — zero-DB anchor search across Pi's `.jsonl` session transcripts on demand.
  - `metis_distill()` — trigger background distillation of pending episodes on demand.
- **Blob-Hash & Git-Anchored Staleness (`injector.ts`, `skills.ts`):** Tracks `sha256` `file_hashes` and `git diff` / `git status -u` for `watched_files`, marking affected rules and skills `stale` for re-verification without auto-discarding them.
- **KV-Cache-Safe Injection (`injector.ts`):** Leaves `systemPrompt` untouched, injects up to 4 scoped rules (~1200 chars) ranked by confidence, Bayesian-smoothed empirical helpfulness, scope, and FTS5 BM25, deduplicates per session, and resets on `session_compact`.
- **Guarded Background Distillation (`distiller.ts`, `distiller-worker.ts`):** Spawns a detached Node 24 worker running `pi --no-session -p` with `PI_METIS_DISABLED=1` and a PID lockfile to distill pending episodes (`create_rule`, `draft_skill`, `noop`) or consolidate duplicate rules without blocking turns.
- **Secret & Injection Guards (`secrets.ts`, `store.ts`):** Redacts API keys, bearer tokens, private keys, high-entropy secrets, and prompt-injection breakout tags/directives before any disk write, and enforces strict rule/excerpt/skill/injection limits.

## Requirements

- **Node.js >= 24.0.0** (uses built-in `node:sqlite` `DatabaseSync` with WAL mode)
- **Pi** (`earendil-works/pi`)

## Usage

Install from npm:

```bash
pi install npm:pi-metis
```

Or install/test from a local clone:

```bash
pi install /path/to/pi-metis
# or load without installing:
pi -e /path/to/pi-metis
```

### Slash Commands

- `/metis status` — show active, stale, archived, and pending episode counts plus top rules
- `/metis pause` / `/metis resume` — toggle injection and recording for the current session
- `/metis prune` — decay rules unused for 30+ days (auto-archiving only when confidence drops below `0.25`)
- `/metis distill` — trigger background distillation for pending episodes
- `/metis consolidate` — run semantic consolidation to merge duplicate active rules
- `/metis export` — write a human-readable `.MEMORY.md` snapshot next to the project's SQLite DB
- `/metis skills` — list project and global Metis-managed procedural skills
- `/metis apply-skill <name>` — export a Metis skill into `<repo>/.pi/skills/<name>/SKILL.md`
- `/metis model [auto | <model> | <provider> <model>]` — open an interactive model picker or configure the distiller model

## Storage & Configuration

All state is stored outside target repositories under `~/.pi/metis/` (override with `PI_METIS_HOME`). Project hashes are anchored to `git rev-parse --git-common-dir` (falling back to `--show-toplevel` and `cwd`), so subdirectories and linked git worktrees share the same project database:

```text
~/.pi/metis/
├── config.json                     # Optional global config
├── global.sqlite                   # Cross-project user preferences
├── <project-hash>.sqlite           # Per-repo rules & episodes
├── <project-hash>.MEMORY.md        # Created by /metis export
└── skills/
    ├── global/<slug>/SKILL.md
    └── <project-hash>/<slug>/SKILL.md
```

Override defaults globally at `~/.pi/metis/config.json` or per-project at `<repo>/.pi/metis.json` (see `DEFAULT_CONFIG` in [src/config.ts](src/config.ts)). For the distiller model, you can simply run **`/metis model`** inside Pi to pick from available models (defaults to `auto`, which uses the active Pi model). Useful environment variables:

- `PI_METIS_DISTILL_MODE` — `auto` (default) or `on-demand`
- `PI_METIS_DISTILL_PROVIDER` — provider for background distillation (e.g. `openrouter`)
- `PI_METIS_DISTILL_MODEL` — model for background distillation (e.g. `openrouter/free`)
- `PI_METIS_PI_BIN` — explicit path to the `pi` binary (defaults to `PATH`, falling back to `~/.local/bin/pi`)

## Development

```bash
npm install
npm run typecheck
npm test
```
