import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DEFAULT_CONFIG, type MetisConfig } from "./config.ts";
import { scanAndRedact } from "./secrets.ts";

export const MAX_RULE_CHARS = DEFAULT_CONFIG.store.maxRuleChars;
export const MAX_EXCERPT_CHARS = DEFAULT_CONFIG.store.maxExcerptChars;
export const MAX_ACTIVE_RULES = DEFAULT_CONFIG.store.maxActiveRules;
export const ARCHIVE_CONFIDENCE_THRESHOLD = DEFAULT_CONFIG.store.archiveConfidenceThreshold;

export type RuleStatus = "active" | "stale" | "archived";
export type EpisodeKind = "causal" | "turn_reflection";

export interface Rule {
  id: string;
  content: string;
  scope_glob: string;
  trigger_cmd: string | null;
  git_sha: string;
  watched_files: string[];
  file_hashes: Record<string, string>;
  pinned: boolean;
  confidence: number;
  times_injected: number;
  times_helped: number;
  times_failed: number;
  status: RuleStatus;
  superseded_by: string | null;
  archive_reason: string | null;
  last_used_at: number;
  created_at: number;
}

export interface Episode {
  id: string;
  session_id: string;
  kind: EpisodeKind;
  fail_cmd: string;
  fail_excerpt: string;
  edited_files: string[];
  diff_excerpt: string;
  pass_cmd: string;
  distilled: number;
  created_at: number;
}

export interface InsertRuleInput {
  content: string;
  scope_glob: string;
  trigger_cmd?: string | null;
  git_sha: string;
  watched_files?: string[];
  file_hashes?: Record<string, string>;
  pinned?: boolean;
  confidence?: number;
}

export interface InsertEpisodeInput {
  session_id: string;
  kind?: EpisodeKind;
  fail_cmd: string;
  fail_excerpt: string;
  edited_files: string[];
  diff_excerpt?: string;
  pass_cmd: string;
}

export interface StoreStats {
  active: number;
  stale: number;
  archived: number;
  pendingEpisodes: number;
}

interface RawRuleRow {
  id: string;
  content: string;
  scope_glob: string;
  trigger_cmd: string | null;
  git_sha: string;
  watched_files: string;
  file_hashes: string | null;
  pinned: number;
  confidence: number;
  times_injected: number;
  times_helped: number;
  times_failed: number;
  status: RuleStatus;
  superseded_by: string | null;
  archive_reason: string | null;
  last_used_at: number;
  created_at: number;
}

interface RawEpisodeRow {
  id: string;
  session_id: string;
  kind: EpisodeKind;
  fail_cmd: string;
  fail_excerpt: string;
  edited_files: string;
  diff_excerpt: string | null;
  pass_cmd: string;
  distilled: number;
  created_at: number;
}

export function resolveRepoRoot(cwd: string): string {
  try {
    const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (commonDir) {
      const resolvedCommon = path.resolve(cwd, commonDir);
      if (path.basename(resolvedCommon) === ".git") {
        return path.dirname(resolvedCommon);
      }
      return resolvedCommon;
    }
  } catch {
    // Not a git repo or older git
  }
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || cwd;
  } catch {
    return cwd;
  }
}

export function projectHash(repoRoot: string): string {
  return createHash("sha256").update(repoRoot).digest("hex").slice(0, 16);
}

export function defaultMetisDir(): string {
  return process.env.PI_METIS_HOME || path.join(os.homedir(), ".pi", "metis");
}

export function defaultDbPath(cwd: string): string {
  if (process.env.PI_METIS_DB_PATH) {
    return process.env.PI_METIS_DB_PATH;
  }
  const root = resolveRepoRoot(cwd);
  return path.join(defaultMetisDir(), `${projectHash(root)}.sqlite`);
}

export function defaultGlobalDbPath(): string {
  if (process.env.PI_METIS_GLOBAL_DB_PATH) {
    return process.env.PI_METIS_GLOBAL_DB_PATH;
  }
  return path.join(defaultMetisDir(), "global.sqlite");
}

export function defaultSkillsDir(cwd: string): string {
  if (process.env.PI_METIS_SKILLS_DIR) {
    return process.env.PI_METIS_SKILLS_DIR;
  }
  const root = resolveRepoRoot(cwd);
  return path.join(defaultMetisDir(), "skills", projectHash(root));
}

export function defaultGlobalSkillsDir(): string {
  if (process.env.PI_METIS_GLOBAL_SKILLS_DIR) {
    return process.env.PI_METIS_GLOBAL_SKILLS_DIR;
  }
  return path.join(defaultMetisDir(), "skills", "global");
}

export function defaultLockPath(cwd: string): string {
  const root = resolveRepoRoot(cwd);
  return path.join(defaultMetisDir(), `${projectHash(root)}.lock`);
}

function clampConfidence(value: number): number {
  return Math.max(0, Math.min(1, Math.round(value * 1000) / 1000));
}

function parseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function tokenSet(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) {
    if (b.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function parseJsonRecord(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function toRule(row: RawRuleRow): Rule {
  return {
    ...row,
    pinned: Boolean(row.pinned),
    watched_files: parseJsonArray(row.watched_files),
    file_hashes: parseJsonRecord(row.file_hashes),
  };
}

function toEpisode(row: RawEpisodeRow): Episode {
  return {
    ...row,
    kind: row.kind ?? "causal",
    diff_excerpt: row.diff_excerpt ?? "",
    edited_files: parseJsonArray(row.edited_files),
  };
}

export class MetisStore {
  private readonly db: DatabaseSync;
  private readonly config: MetisConfig;
  readonly dbPath: string;

  constructor(dbPath: string, config: MetisConfig = DEFAULT_CONFIG) {
    this.dbPath = dbPath;
    this.config = config;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath, { timeout: this.config.store.sqliteTimeoutMs });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(this.config.store.sqliteTimeoutMs))};`);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rules (
        id              TEXT PRIMARY KEY,
        content         TEXT NOT NULL,
        scope_glob      TEXT NOT NULL,
        trigger_cmd     TEXT,
        git_sha         TEXT NOT NULL,
        watched_files   TEXT NOT NULL,
        file_hashes     TEXT DEFAULT '{}',
        pinned          INTEGER DEFAULT 0,
        confidence      REAL DEFAULT 0.6,
        times_injected  INTEGER DEFAULT 0,
        times_helped    INTEGER DEFAULT 0,
        times_failed    INTEGER DEFAULT 0,
        status          TEXT DEFAULT 'active',
        superseded_by   TEXT,
        archive_reason  TEXT,
        last_used_at    INTEGER NOT NULL,
        created_at      INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS episodes (
        id              TEXT PRIMARY KEY,
        session_id      TEXT NOT NULL,
        kind            TEXT DEFAULT 'causal',
        fail_cmd        TEXT NOT NULL,
        fail_excerpt    TEXT NOT NULL,
        edited_files    TEXT NOT NULL,
        diff_excerpt    TEXT DEFAULT '',
        pass_cmd        TEXT NOT NULL,
        distilled       INTEGER DEFAULT 0,
        created_at      INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS rules_fts USING fts5(
        content,
        scope_glob,
        content='rules',
        content_rowid='rowid'
      );

      CREATE TRIGGER IF NOT EXISTS rules_ai AFTER INSERT ON rules BEGIN
        INSERT INTO rules_fts(rowid, content, scope_glob)
        VALUES (new.rowid, new.content, new.scope_glob);
      END;

      CREATE TRIGGER IF NOT EXISTS rules_ad AFTER DELETE ON rules BEGIN
        INSERT INTO rules_fts(rules_fts, rowid, content, scope_glob)
        VALUES ('delete', old.rowid, old.content, old.scope_glob);
      END;

      CREATE TRIGGER IF NOT EXISTS rules_au AFTER UPDATE ON rules BEGIN
        INSERT INTO rules_fts(rules_fts, rowid, content, scope_glob)
        VALUES ('delete', old.rowid, old.content, old.scope_glob);
        INSERT INTO rules_fts(rowid, content, scope_glob)
        VALUES (new.rowid, new.content, new.scope_glob);
      END;
    `);

    this.ensureColumn("rules", "pinned", "INTEGER DEFAULT 0");
    this.ensureColumn("rules", "file_hashes", "TEXT DEFAULT '{}'");
    this.ensureColumn("rules", "superseded_by", "TEXT");
    this.ensureColumn("rules", "archive_reason", "TEXT");
    this.ensureColumn("episodes", "kind", "TEXT DEFAULT 'causal'");
    this.ensureColumn("episodes", "diff_excerpt", "TEXT DEFAULT ''");
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    }
  }

  insertRule(input: InsertRuleInput, now = Date.now()): Rule {
    const cleanContent = scanAndRedact(input.content)
      .sanitized.trim()
      .slice(0, this.config.store.maxRuleChars);
    const scopeGlob = input.scope_glob.trim() || "*";
    const watchedFiles = JSON.stringify(input.watched_files ?? []);
    const fileHashes = JSON.stringify(input.file_hashes ?? {});

    const existing = this.db
      .prepare(
        `SELECT * FROM rules WHERE content = ? AND scope_glob = ? AND status != 'archived' LIMIT 1`
      )
      .get(cleanContent, scopeGlob) as RawRuleRow | undefined;

    if (existing) {
      const bumped = clampConfidence(
        Math.max(existing.confidence, input.confidence ?? this.config.store.defaultConfidence) + 0.05
      );
      const pinnedVal = input.pinned !== undefined ? (input.pinned ? 1 : 0) : existing.pinned;
      this.db
        .prepare(
          `UPDATE rules SET git_sha = ?, watched_files = ?, file_hashes = ?, pinned = ?, confidence = ?, status = 'active', last_used_at = ? WHERE id = ?`
        )
        .run(input.git_sha, watchedFiles, fileHashes, pinnedVal, bumped, now, existing.id);
      return this.getRuleById(existing.id)!;
    }

    // Near-duplicate check within the same scope_glob
    const newTokens = tokenSet(cleanContent);
    const sameScope = this.db
      .prepare(`SELECT * FROM rules WHERE scope_glob = ? AND status = 'active'`)
      .all(scopeGlob) as unknown as RawRuleRow[];
    for (const candidate of sameScope) {
      if (jaccardSimilarity(newTokens, tokenSet(candidate.content)) >= 0.72) {
        const bumped = clampConfidence(
          Math.max(candidate.confidence, input.confidence ?? this.config.store.defaultConfidence) + 0.05
        );
        const pinnedVal = input.pinned ? 1 : candidate.pinned;
        this.db
          .prepare(
            `UPDATE rules SET content = ?, git_sha = ?, watched_files = ?, file_hashes = ?, pinned = ?, confidence = ?, last_used_at = ? WHERE id = ?`
          )
          .run(
            cleanContent,
            input.git_sha,
            watchedFiles,
            fileHashes,
            pinnedVal,
            bumped,
            now,
            candidate.id
          );
        return this.getRuleById(candidate.id)!;
      }
    }

    const id = randomUUID();
    const confidence = clampConfidence(input.confidence ?? this.config.store.defaultConfidence);
    const pinnedVal = input.pinned ? 1 : 0;

    this.db
      .prepare(
        `INSERT INTO rules (id, content, scope_glob, trigger_cmd, git_sha, watched_files, file_hashes, pinned, confidence, status, last_used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`
      )
      .run(
        id,
        cleanContent,
        scopeGlob,
        input.trigger_cmd ?? null,
        input.git_sha,
        watchedFiles,
        fileHashes,
        pinnedVal,
        confidence,
        now,
        now
      );

    this.enforceActiveRuleCap();
    return this.getRuleById(id)!;
  }

  private enforceActiveRuleCap(): void {
    const countRow = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM rules WHERE status = 'active'`)
      .get() as { cnt: number };
    const excess = countRow.cnt - this.config.store.maxActiveRules;
    if (excess <= 0) return;

    this.db
      .prepare(
        `UPDATE rules SET status = 'archived'
         WHERE id IN (
           SELECT id FROM rules WHERE status = 'active'
           ORDER BY confidence ASC, last_used_at ASC
           LIMIT ?
         )`
      )
      .run(excess);
  }

  getRuleById(id: string): Rule | null {
    const row = this.db.prepare(`SELECT * FROM rules WHERE id = ?`).get(id) as
      | RawRuleRow
      | undefined;
    return row ? toRule(row) : null;
  }

  updateRule(
    idOrPrefix: string,
    updates: {
      content?: string;
      scope_glob?: string;
      watched_files?: string[];
      pinned?: boolean;
      git_sha?: string;
      reason?: string;
    },
    now = Date.now()
  ): Rule | null {
    const match = this.listAllRules().find(
      (r) => r.id === idOrPrefix || r.id.startsWith(idOrPrefix)
    );
    if (!match) return null;

    // Preserve the prior version as an archived row linked via superseded_by
    const retiredId = randomUUID();
    const archiveReason = updates.reason
      ? scanAndRedact(updates.reason).sanitized.trim().slice(0, 200)
      : "superseded";
    this.db
      .prepare(
        `INSERT INTO rules (id, content, scope_glob, trigger_cmd, git_sha, watched_files, pinned, confidence, times_injected, times_helped, times_failed, status, superseded_by, archive_reason, last_used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'archived', ?, ?, ?, ?)`
      )
      .run(
        retiredId,
        match.content,
        match.scope_glob,
        match.trigger_cmd,
        match.git_sha,
        JSON.stringify(match.watched_files),
        match.pinned ? 1 : 0,
        match.confidence,
        match.times_injected,
        match.times_helped,
        match.times_failed,
        match.id,
        archiveReason,
        now,
        match.created_at
      );

    const nextContent =
      updates.content !== undefined
        ? scanAndRedact(updates.content).sanitized.trim().slice(0, this.config.store.maxRuleChars)
        : match.content;
    const nextScope =
      updates.scope_glob !== undefined ? updates.scope_glob.trim() || "*" : match.scope_glob;
    const nextWatched =
      updates.watched_files !== undefined
        ? JSON.stringify(updates.watched_files)
        : JSON.stringify(match.watched_files);
    const nextPinned = updates.pinned !== undefined ? (updates.pinned ? 1 : 0) : match.pinned ? 1 : 0;
    const nextSha = updates.git_sha ?? match.git_sha;

    this.db
      .prepare(
        `UPDATE rules SET content = ?, scope_glob = ?, watched_files = ?, pinned = ?, git_sha = ?, status = 'active', last_used_at = ? WHERE id = ?`
      )
      .run(nextContent, nextScope, nextWatched, nextPinned, nextSha, now, match.id);

    return this.getRuleById(match.id);
  }

  listActiveRules(minConfidence = 0.4): Rule[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM rules WHERE status = 'active' AND confidence >= ? ORDER BY confidence DESC, last_used_at DESC`
      )
      .all(minConfidence) as unknown as RawRuleRow[];
    return rows.map(toRule);
  }

  listAllRules(): Rule[] {
    const rows = this.db
      .prepare(`SELECT * FROM rules ORDER BY status ASC, confidence DESC, last_used_at DESC`)
      .all() as unknown as RawRuleRow[];
    return rows.map(toRule);
  }

  searchRulesFts(ftsQuery: string, minConfidence = 0.4, limit = 10): Rule[] {
    if (!ftsQuery.trim()) return [];
    const rows = this.db
      .prepare(
        `SELECT r.* FROM rules_fts f
         JOIN rules r ON r.rowid = f.rowid
         WHERE rules_fts MATCH ? AND r.status = 'active' AND r.confidence >= ?
         ORDER BY rank
         LIMIT ?`
      )
      .all(ftsQuery, minConfidence, limit) as unknown as RawRuleRow[];
    return rows.map(toRule);
  }

  markRulesStale(ids: string[]): number {
    if (ids.length === 0) return 0;
    const stmt = this.db.prepare(`UPDATE rules SET status = 'stale' WHERE id = ? AND status = 'active'`);
    let changed = 0;
    for (const id of ids) {
      const res = stmt.run(id);
      changed += Number(res.changes);
    }
    return changed;
  }

  reanchorRule(
    id: string,
    gitSha: string,
    stillValid: boolean,
    now = Date.now(),
    reason?: string,
    fileHashes?: Record<string, string>
  ): Rule | null {
    const existing = this.getRuleById(id);
    if (!existing) return null;

    if (stillValid) {
      const nextHashes = fileHashes ? JSON.stringify(fileHashes) : JSON.stringify(existing.file_hashes);
      this.db
        .prepare(
          `UPDATE rules SET git_sha = ?, file_hashes = ?, status = 'active', confidence = ?, last_used_at = ? WHERE id = ?`
        )
        .run(gitSha, nextHashes, clampConfidence(Math.max(existing.confidence, 0.6)), now, id);
    } else {
      const archiveReason = reason
        ? scanAndRedact(reason).sanitized.trim().slice(0, 200)
        : null;
      this.db
        .prepare(
          `UPDATE rules SET status = 'archived', archive_reason = COALESCE(?, archive_reason), last_used_at = ? WHERE id = ?`
        )
        .run(archiveReason, now, id);
    }
    return this.getRuleById(id);
  }

  adjustConfidence(
    id: string,
    delta: number,
    helpedDelta = 0,
    failedDelta = 0,
    now = Date.now()
  ): Rule | null {
    const existing = this.getRuleById(id);
    if (!existing) return null;
    const nextConfidence = clampConfidence(existing.confidence + delta);
    const nextStatus: RuleStatus =
      nextConfidence < this.config.store.archiveConfidenceThreshold ? "archived" : existing.status;

    this.db
      .prepare(
        `UPDATE rules
         SET confidence = ?,
             times_helped = times_helped + ?,
             times_failed = times_failed + ?,
             status = ?,
             last_used_at = ?
         WHERE id = ?`
      )
      .run(nextConfidence, helpedDelta, failedDelta, nextStatus, now, id);

    return this.getRuleById(id);
  }

  incrementInjected(ids: string[], now = Date.now()): void {
    if (ids.length === 0) return;
    const stmt = this.db.prepare(
      `UPDATE rules SET times_injected = times_injected + 1, last_used_at = ? WHERE id = ?`
    );
    for (const id of ids) {
      stmt.run(now, id);
    }
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value);
  }

  maybeAutoPrune(now = Date.now()): { decayed: number; purgedEpisodes: number; purgedRules: number } | null {
    const last = Number(this.getMeta("last_prune_at") ?? "0");
    if (now - last < 24 * 60 * 60 * 1000) {
      return null;
    }
    const res = this.pruneRules(this.config.store.unusedDecayDays, now);
    this.setMeta("last_prune_at", String(now));
    return res;
  }

  pruneRules(
    unusedDays = 30,
    now = Date.now(),
    retentionDays = 90
  ): { decayed: number; purgedEpisodes: number; purgedRules: number } {
    const cutoffMs = now - unusedDays * 24 * 60 * 60 * 1000;
    const unusedRows = this.db
      .prepare(`SELECT id FROM rules WHERE status IN ('active', 'stale') AND last_used_at < ?`)
      .all(cutoffMs) as Array<{ id: string }>;

    for (const row of unusedRows) {
      this.adjustConfidence(row.id, -0.1, 0, 0, now);
    }

    const retentionCutoffMs = now - retentionDays * 24 * 60 * 60 * 1000;
    const epRes = this.db
      .prepare(`DELETE FROM episodes WHERE distilled = 1 AND created_at < ?`)
      .run(retentionCutoffMs);
    const ruleRes = this.db
      .prepare(`DELETE FROM rules WHERE status = 'archived' AND last_used_at < ?`)
      .run(retentionCutoffMs);

    this.db.exec("PRAGMA optimize;");

    return {
      decayed: unusedRows.length,
      purgedEpisodes: Number(epRes.changes),
      purgedRules: Number(ruleRes.changes),
    };
  }

  insertEpisode(input: InsertEpisodeInput, now = Date.now()): Episode {
    const id = randomUUID();
    const kind: EpisodeKind = input.kind ?? "causal";
    const failCmd = scanAndRedact(input.fail_cmd).sanitized.trim();
    const failExcerpt = scanAndRedact(input.fail_excerpt)
      .sanitized.trim()
      .slice(-this.config.store.maxExcerptChars);
    const diffExcerpt = scanAndRedact(input.diff_excerpt ?? "")
      .sanitized.trim()
      .slice(0, 1000);
    const passCmd = scanAndRedact(input.pass_cmd).sanitized.trim();
    const editedFiles = JSON.stringify(input.edited_files);

    this.db
      .prepare(
        `INSERT INTO episodes (id, session_id, kind, fail_cmd, fail_excerpt, edited_files, diff_excerpt, pass_cmd, distilled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(id, input.session_id, kind, failCmd, failExcerpt, editedFiles, diffExcerpt, passCmd, now);

    const row = this.db
      .prepare(`SELECT * FROM episodes WHERE id = ?`)
      .get(id) as unknown as RawEpisodeRow;
    return toEpisode(row);
  }

  listPendingEpisodes(limit = 10): Episode[] {
    const rows = this.db
      .prepare(`SELECT * FROM episodes WHERE distilled = 0 ORDER BY created_at ASC LIMIT ?`)
      .all(limit) as unknown as RawEpisodeRow[];
    return rows.map(toEpisode);
  }

  markEpisodesDistilled(ids: string[]): number {
    if (ids.length === 0) return 0;
    const stmt = this.db.prepare(`UPDATE episodes SET distilled = 1 WHERE id = ?`);
    let updated = 0;
    for (const id of ids) {
      updated += Number(stmt.run(id).changes);
    }
    return updated;
  }

  getStats(): StoreStats {
    const rows = this.db
      .prepare(`SELECT status, COUNT(*) as cnt FROM rules GROUP BY status`)
      .all() as Array<{ status: RuleStatus; cnt: number }>;

    const counts: Record<RuleStatus, number> = { active: 0, stale: 0, archived: 0 };
    for (const r of rows) {
      counts[r.status] = r.cnt;
    }

    const epRow = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM episodes WHERE distilled = 0`)
      .get() as { cnt: number };

    return {
      ...counts,
      pendingEpisodes: epRow.cnt,
    };
  }

  exportMarkdown(): string {
    const all = this.listAllRules();
    const pinned = all.filter((r) => r.status === "active" && r.pinned);
    const active = all.filter((r) => r.status === "active" && !r.pinned);
    const stale = all.filter((r) => r.status === "stale");

    const formatRule = (r: Rule) =>
      `- \`[${r.id.slice(0, 8)}]\` **(${r.scope_glob})** conf=${r.confidence.toFixed(2)} — ${r.content}`;

    const sections: string[] = ["# pi-metis Memory Snapshot", ""];
    if (pinned.length > 0) {
      sections.push("## Pinned", ...pinned.map(formatRule), "");
    }
    if (active.length > 0) {
      sections.push("## Active Rules", ...active.map(formatRule), "");
    }
    if (stale.length > 0) {
      sections.push("## Stale (Needs Verification)", ...stale.map(formatRule), "");
    }
    if (pinned.length === 0 && active.length === 0 && stale.length === 0) {
      sections.push("_No active or stale rules stored._", "");
    }
    return sections.join("\n");
  }

  close(): void {
    this.db.close();
  }
}
