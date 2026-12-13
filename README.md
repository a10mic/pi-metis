# pi-metis

A closed-loop, git-anchored, decay-aware self-improving memory and skill extension for [Pi](https://github.com/earendil-works/pi) (`packages/coding-agent`).

Instead of appending unbounded markdown reflections, `pi-metis` treats learned rules and skills as **hypotheses** backed by SQLite (`node:sqlite` + FTS5), deterministic `fail -> edit -> pass` causal attribution, git-diff staleness checks, confidence decay, and central LLM tools.

## Features

- **Deterministic Causal Attribution (`observer.ts`):** Captures verified `fail -> edit -> pass` episodes from `tool_result` events, plus `turn_reflection` episodes on user corrections at `agent_end`.
- **Two-Tier Memory (`store.ts`):** Per-project SQLite (`<project-hash>.sqlite`) for repo conventions plus `global.sqlite` for cross-project user preferences.
- **Central LLM Tools (`index.ts`):**
  - `metis_remember(content, scope_glob?, watched_files?, pinned?, tier?, replace_id?)` — save or refine rules, conventions, and standing preferences (`project` or `global`).
  - `metis_recall(query?, scope?, include_stale?)` — search active/stale rules via FTS5 or file scope across project and global stores.
  - `metis_forget(id)` — archive outdated rules.
  - `metis_verify_rule(id, still_valid)` — re-anchor stale rules to the current `git HEAD` or archive them.
  - `metis_skill_manage(action, name?, description?, content?, verify_cmd?, old_text?, new_text?)` — create, patch, read, list, verify (`verify_cmd`), or delete reusable `SKILL.md` workflows (15 KB cap, secret-scanned).
  - `metis_session_search(query, current_project_only?, limit?)` — zero-DB anchor search across Pi's `.jsonl` session transcripts on demand.
- **Git-Anchored Staleness (`injector.ts`, `skills.ts`):** Detects changes to `watched_files` or dependency lockfiles via `git diff` and `git status`, marking affected rules and skills `stale` for re-verification.
- **KV-Cache-Safe Injection (`injector.ts`):** Leaves `systemPrompt` untouched, injects up to 4 scoped rules (~1200 chars) as a turn-level message, deduplicates per session, and resets on `session_compact`.
- **Guarded Background Distillation (`distiller.ts`, `distiller-worker.ts`):** Spawns a detached Node 24 worker running `pi --no-session -p` with `PI_METIS_DISABLED=1` and a PID lockfile to distill pending episodes into `create_rule`, `draft_skill`, or `noop` without blocking turns.
- **Secret Scanning & Hard Caps (`secrets.ts`, `store.ts`):** Redacts API keys, bearer tokens, private keys, and high-entropy secrets before any disk write, and enforces strict rule/excerpt/skill/injection limits.

## Requirements

- **Node.js >= 24.0.0** (uses built-in `node:sqlite` `DatabaseSync` with WAL mode)
- **Pi** (`earendil-works/pi`)

## Usage

Test locally with Pi:

```bash
pi -e /path/to/pi-metis/src/index.ts
```

Or install as a Pi package:

```bash
pi install /path/to/pi-metis
```

### Slash Commands

- `/metis status` — show active, stale, archived, and pending episode counts plus top rules
- `/metis pause` / `/metis resume` — toggle injection and recording for the current session
- `/metis prune` — archive stale rules and decay rules unused for 30+ days
- `/metis distill` — trigger background distillation for pending episodes
- `/metis export` — write a human-readable `.MEMORY.md` snapshot next to the project's SQLite DB
- `/metis skills` — list Metis-managed procedural skills
- `/metis apply-skill <name>` — export a Metis skill into `<repo>/.pi/skills/<name>/SKILL.md`

## Storage & Configuration

All state is stored outside target repositories under `~/.pi/metis/` (override with `PI_METIS_HOME`):

```text
~/.pi/metis/
├── config.json                     # Optional global config
├── global.sqlite                   # Cross-project user preferences
├── <project-hash>.sqlite           # Per-repo rules & episodes
├── <project-hash>.MEMORY.md        # Created by /metis export
└── skills/<project-hash>/<slug>/SKILL.md
```

Override defaults globally at `~/.pi/metis/config.json` or per-project at `<repo>/.pi/metis.json` (see `DEFAULT_CONFIG` in [src/config.ts](src/config.ts)). Useful environment variables:

- `PI_METIS_DISTILL_PROVIDER` — provider for background distillation (e.g. `openrouter`)
- `PI_METIS_DISTILL_MODEL` — model for background distillation (e.g. `openrouter/free`)
- `PI_METIS_PI_BIN` — explicit path to the `pi` binary (defaults to `PATH`, falling back to `~/.local/bin/pi`)

## Development

```bash
npm install
npm run typecheck
npm test
```
