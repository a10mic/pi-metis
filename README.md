# pi-metis

A closed-loop, git-anchored, decay-aware self-improving memory extension for [Pi](https://github.com/earendil-works/pi) (`packages/coding-agent`).

Instead of appending unbounded markdown reflections, `pi-metis` treats learned rules as **hypotheses** backed by SQLite (`node:sqlite` + FTS5), deterministic `fail -> edit -> pass` causal attribution, git-diff staleness checks, confidence decay, and central LLM tools.

## Features

- **Deterministic Causal Attribution (`observer.ts`):** Captures verified `fail -> edit -> pass` episodes from `tool_result` events, plus `turn_reflection` episodes on user corrections at `agent_end`.
- **Central LLM Tools (`index.ts`):**
  - `metis_remember(content, scope_glob?, watched_files?, pinned?, replace_id?)` — save or refine rules, conventions, and standing preferences.
  - `metis_recall(query?, scope?, include_stale?)` — search active/stale rules via FTS5 or file scope.
  - `metis_forget(id)` — archive outdated rules.
  - `metis_verify_rule(id, still_valid)` — re-anchor stale rules to the current `git HEAD` or archive them.
- **Git-Anchored Staleness (`injector.ts`):** Detects changes to `watched_files` or dependency lockfiles via `git diff` and `git status`, marking affected rules `stale` for re-verification.
- **KV-Cache-Safe Injection (`injector.ts`):** Leaves `systemPrompt` untouched, injects up to 4 scoped rules (~1200 chars) as a turn-level message, deduplicates per session, and resets on `session_compact`.
- **Guarded Background Distillation (`distiller.ts`, `distiller-worker.ts`):** Spawns a detached Node 24 worker running `pi -p` with `PI_METIS_DISABLED=1` and a PID lockfile to distill pending episodes into rules without blocking turns.
- **Secret Scanning & Hard Caps (`secrets.ts`, `store.ts`):** Redacts API keys, bearer tokens, private keys, and high-entropy secrets before any SQLite write, and enforces strict rule/excerpt/injection limits.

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

## Storage & Configuration

Per-repo databases are stored outside target repositories at:

```text
~/.pi/metis/<project-hash>.sqlite
```

Override defaults globally at `~/.pi/metis/config.json` or per-project at `<repo>/.pi/metis.json` (see `DEFAULT_CONFIG` in [src/config.ts](src/config.ts)). Set `PI_METIS_DISTILL_MODEL` to target a specific model for background distillation.

## Development

```bash
npm install
npm run typecheck
npm test
```
