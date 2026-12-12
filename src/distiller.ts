import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG, type MetisConfig } from "./config.ts";
import { defaultLockPath, type Episode, type MetisStore, type Rule } from "./store.ts";

export const LOCK_TTL_MS = DEFAULT_CONFIG.distiller.lockTtlMs;

export type DistillationAction =
  | {
      type: "create_rule";
      content: string;
      scope_glob: string;
      trigger_cmd?: string | null;
      watched_files?: string[];
    }
  | {
      type: "noop";
      reason?: string;
    };

interface LockData {
  pid: number;
  startedAt: number;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function isLockActive(lockPath: string, now = Date.now(), ttlMs = LOCK_TTL_MS): boolean {
  if (!fs.existsSync(lockPath)) return false;
  try {
    const raw = fs.readFileSync(lockPath, "utf-8");
    const parsed = JSON.parse(raw) as Partial<LockData>;
    if (typeof parsed.pid !== "number" || typeof parsed.startedAt !== "number") {
      return false;
    }
    if (now - parsed.startedAt >= ttlMs) {
      return false;
    }
    return isPidAlive(parsed.pid);
  } catch {
    return false;
  }
}

export function acquireLock(lockPath: string, now = Date.now(), ttlMs = LOCK_TTL_MS): boolean {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  if (isLockActive(lockPath, now, ttlMs)) {
    return false;
  }
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Ignore if absent
  }

  try {
    const payload: LockData = { pid: process.pid, startedAt: now };
    fs.writeFileSync(lockPath, JSON.stringify(payload), { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

export function releaseLock(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Ignore if already removed
  }
}

export function buildDistillationPrompt(
  episodes: Episode[],
  existingRules: Rule[] = []
): string {
  const serialized = JSON.stringify(
    episodes.map((ep) => ({
      id: ep.id,
      kind: ep.kind,
      fail_cmd: ep.fail_cmd,
      fail_excerpt: ep.fail_excerpt,
      edited_files: ep.edited_files,
      pass_cmd: ep.pass_cmd,
    })),
    null,
    2
  );

  const existingSection =
    existingRules.length > 0
      ? [
          "",
          "Existing active rules (do NOT duplicate these; return noop if already covered):",
          ...existingRules.slice(0, 15).map((r) => `- (${r.scope_glob}) ${r.content}`),
        ]
      : [];

  return [
    "You are a concise engineering memory distiller.",
    "Given these verified causal episodes and turn reflections, extract ONLY reusable, non-obvious codebase rules or user preferences.",
    "Discard one-off typos, routine chatter, already-covered rules, or transient flakes as noop.",
    "Respond ONLY with a valid JSON array of objects matching one of:",
    '1) {"type":"create_rule","content":"<max 200 chars actionable rule>","scope_glob":"<glob like src/** or *>","trigger_cmd":"<optional command or null>","watched_files":["<relative paths>"]}',
    '2) {"type":"noop","reason":"<brief reason>"}',
    ...existingSection,
    "",
    "Episodes:",
    serialized,
  ].join("\n");
}

export function parseDistillationOutput(rawOutput: string): DistillationAction[] {
  const trimmed = rawOutput.trim();
  if (!trimmed) return [];

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenceMatch ? fenceMatch[1] : trimmed).trim();

  const arrayStart = candidate.indexOf("[");
  const arrayEnd = candidate.lastIndexOf("]");
  if (arrayStart === -1 || arrayEnd <= arrayStart) return [];

  const parsed = JSON.parse(candidate.slice(arrayStart, arrayEnd + 1));
  if (!Array.isArray(parsed)) return [];

  const actions: DistillationAction[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "noop") {
      actions.push({
        type: "noop",
        reason: typeof item.reason === "string" ? item.reason : undefined,
      });
    } else if (
      item.type === "create_rule" &&
      typeof item.content === "string" &&
      item.content.trim().length > 0
    ) {
      actions.push({
        type: "create_rule",
        content: item.content.trim(),
        scope_glob: typeof item.scope_glob === "string" && item.scope_glob.trim() ? item.scope_glob.trim() : "*",
        trigger_cmd: typeof item.trigger_cmd === "string" ? item.trigger_cmd : null,
        watched_files: Array.isArray(item.watched_files)
          ? item.watched_files.filter((x: unknown): x is string => typeof x === "string")
          : [],
      });
    }
  }
  return actions;
}

export function applyDistillationActions(
  store: MetisStore,
  actions: DistillationAction[],
  gitSha: string,
  fallbackWatchedFiles: string[] = []
): number {
  let created = 0;
  for (const action of actions) {
    if (action.type !== "create_rule") continue;
    const watched =
      action.watched_files && action.watched_files.length > 0
        ? action.watched_files
        : fallbackWatchedFiles;
    store.insertRule({
      content: action.content,
      scope_glob: action.scope_glob,
      trigger_cmd: action.trigger_cmd ?? null,
      git_sha: gitSha,
      watched_files: watched,
    });
    created += 1;
  }
  return created;
}

export function maybeSpawnDistiller(
  store: MetisStore,
  dbPath: string,
  cwd: string,
  lockPath = defaultLockPath(cwd),
  config: MetisConfig = DEFAULT_CONFIG
): boolean {
  const pending = store.listPendingEpisodes(1);
  if (pending.length === 0) return false;
  if (isLockActive(lockPath, Date.now(), config.distiller.lockTtlMs)) return false;

  const workerPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "distiller-worker.ts");
  const child = spawn(
    process.execPath,
    [workerPath, "--db", dbPath, "--cwd", cwd, "--lock", lockPath],
    {
      cwd,
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        PI_METIS_DISABLED: "1",
      },
    }
  );
  child.unref();
  return true;
}
