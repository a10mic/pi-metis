import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG, type MetisConfig } from "./config.ts";
import type { MetisSkill, SkillStore } from "./skills.ts";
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
      type: "draft_skill";
      name: string;
      description: string;
      content: string;
      verify_cmd?: string | null;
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
  existingRules: Rule[] = [],
  existingSkills: MetisSkill[] = []
): string {
  const serialized = JSON.stringify(
    episodes.map((ep) => ({
      id: ep.id,
      kind: ep.kind,
      fail_cmd: ep.fail_cmd,
      fail_excerpt: ep.fail_excerpt,
      edited_files: ep.edited_files,
      diff_excerpt: ep.diff_excerpt || undefined,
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

  const skillsSection =
    existingSkills.length > 0
      ? [
          "",
          "Existing Metis skills (use same name to append/update if relevant):",
          ...existingSkills.slice(0, 10).map((s) => `- ${s.name}: ${s.description}`),
        ]
      : [];

  return [
    "You are a concise engineering memory distiller.",
    "Given these verified causal episodes (with diff_excerpt) and turn reflections, extract ONLY reusable, non-obvious codebase rules or multi-step skill procedures.",
    "IMPORTANT: If pass_cmd does NOT actually verify fail_cmd (e.g. git status or ls after a test failure) or diff_excerpt is unrelated, return noop.",
    "For rework_detected episodes, return noop if the follow-up edit simply added new functionality rather than correcting or reverting the prior edit.",
    "Keep watched_files tightly scoped to specific leaf/config files the rule directly depends on (avoid high-churn hub files like index.ts or package.json unless essential); use scope_glob for directory scoping.",
    "Use draft_skill ONLY when 3+ episodes cluster around a repeatable multi-step workflow; otherwise use create_rule or noop.",
    "Discard one-off typos, routine chatter, already-covered rules, or transient flakes as noop.",
    "Respond ONLY with a valid JSON array of objects matching one of:",
    '1) {"type":"create_rule","content":"<max 200 chars actionable rule>","scope_glob":"<glob like src/** or *>","trigger_cmd":"<optional command or null>","watched_files":["<relative paths>"]}',
    '2) {"type":"draft_skill","name":"<kebab-case-slug>","description":"<short description>","content":"<markdown steps & pitfalls>","verify_cmd":"<optional shell command or null>"}',
    '3) {"type":"noop","reason":"<brief reason>"}',
    ...existingSection,
    ...skillsSection,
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
      item.type === "draft_skill" &&
      typeof item.name === "string" &&
      item.name.trim().length > 0 &&
      typeof item.content === "string" &&
      item.content.trim().length > 0
    ) {
      actions.push({
        type: "draft_skill",
        name: item.name.trim(),
        description:
          typeof item.description === "string" && item.description.trim()
            ? item.description.trim()
            : item.name.trim(),
        content: item.content.trim(),
        verify_cmd: typeof item.verify_cmd === "string" ? item.verify_cmd : null,
        watched_files: Array.isArray(item.watched_files)
          ? item.watched_files.filter((x: unknown): x is string => typeof x === "string")
          : [],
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
  fallbackWatchedFiles: string[] = [],
  skillStore?: SkillStore,
  hashFilesFn?: (files: string[]) => Record<string, string>
): number {
  let applied = 0;
  for (const action of actions) {
    if (action.type === "create_rule") {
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
        file_hashes: hashFilesFn ? hashFilesFn(watched) : {},
      });
      applied += 1;
    } else if (action.type === "draft_skill" && skillStore) {
      const existing = skillStore.getSkill(action.name);
      if (existing) {
        skillStore.patchSkill(action.name, "", action.content, gitSha);
      } else {
        const watched =
          action.watched_files && action.watched_files.length > 0
            ? action.watched_files
            : fallbackWatchedFiles;
        skillStore.createSkill({
          name: action.name,
          description: action.description,
          content: action.content,
          verify_cmd: action.verify_cmd ?? null,
          watched_files: watched,
          file_hashes: hashFilesFn ? hashFilesFn(watched) : {},
          git_sha: gitSha,
        });
      }
      applied += 1;
    }
  }
  return applied;
}

export function maybeSpawnDistiller(
  store: MetisStore,
  dbPath: string,
  cwd: string,
  lockPath = defaultLockPath(cwd),
  config: MetisConfig = DEFAULT_CONFIG,
  runtimeModel?: { provider?: string; id?: string }
): boolean {
  const pending = store.listPendingEpisodes(1);
  if (pending.length === 0) return false;
  if (isLockActive(lockPath, Date.now(), config.distiller.lockTtlMs)) return false;

  const workerPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "distiller-worker.ts");
  const args = [workerPath, "--mode", "distill", "--db", dbPath, "--cwd", cwd, "--lock", lockPath];
  if (runtimeModel?.provider) args.push("--provider", runtimeModel.provider);
  if (runtimeModel?.id) args.push("--model", runtimeModel.id);

  const child = spawn(
    process.execPath,
    args,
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

export interface ConsolidationOp {
  merge_ids: string[];
  merged_content: string;
  scope_glob: string;
  reason?: string;
}

export function buildConsolidationPrompt(rules: Rule[]): string {
  const serialized = rules.slice(0, 60).map((r) => ({
    id: r.id.slice(0, 8),
    scope_glob: r.scope_glob,
    confidence: r.confidence,
    content: r.content,
  }));

  return [
    "You are a concise engineering memory consolidator.",
    "Identify ONLY clearly redundant or semantically duplicate rules in the same scope and merge them.",
    "Do NOT merge distinct rules. Respond ONLY with a JSON array of objects (or [] if nothing to merge):",
    '[{"merge_ids":["<id1>","<id2>"],"merged_content":"<max 200 chars>","scope_glob":"<glob>","reason":"<brief reason>"}]',
    "",
    "Active Rules:",
    JSON.stringify(serialized, null, 2),
  ].join("\n");
}

export function parseConsolidationOutput(rawOutput: string): ConsolidationOp[] {
  const trimmed = rawOutput.trim();
  if (!trimmed) return [];

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = (fenceMatch ? fenceMatch[1] : trimmed).trim();

  const arrayStart = candidate.indexOf("[");
  const arrayEnd = candidate.lastIndexOf("]");
  if (arrayStart === -1 || arrayEnd <= arrayStart) return [];

  const parsed = JSON.parse(candidate.slice(arrayStart, arrayEnd + 1));
  if (!Array.isArray(parsed)) return [];

  const ops: ConsolidationOp[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    if (
      Array.isArray(item.merge_ids) &&
      item.merge_ids.length >= 2 &&
      typeof item.merged_content === "string" &&
      item.merged_content.trim().length > 0
    ) {
      ops.push({
        merge_ids: item.merge_ids.filter((x: unknown): x is string => typeof x === "string"),
        merged_content: item.merged_content.trim(),
        scope_glob:
          typeof item.scope_glob === "string" && item.scope_glob.trim()
            ? item.scope_glob.trim()
            : "*",
        reason: typeof item.reason === "string" ? item.reason : undefined,
      });
    }
  }
  return ops;
}

export function applyConsolidationOps(
  store: MetisStore,
  ops: ConsolidationOp[],
  gitSha: string
): number {
  let mergedCount = 0;
  const active = store.listActiveRules(0);

  for (const op of ops) {
    const matched = op.merge_ids
      .map((prefix) => active.find((r) => r.id === prefix || r.id.startsWith(prefix)))
      .filter((r): r is Rule => Boolean(r));
    if (matched.length < 2) continue;

    matched.sort((a, b) => b.confidence - a.confidence);
    const keeper = matched[0];
    store.updateRule(keeper.id, {
      content: op.merged_content,
      scope_glob: op.scope_glob,
      git_sha: gitSha,
      reason: op.reason ?? "consolidated",
    });

    for (let i = 1; i < matched.length; i += 1) {
      store.reanchorRule(
        matched[i].id,
        gitSha,
        false,
        Date.now(),
        `consolidated into ${keeper.id.slice(0, 8)}`
      );
    }
    mergedCount += 1;
  }

  return mergedCount;
}

export function maybeSpawnConsolidator(
  store: MetisStore,
  dbPath: string,
  cwd: string,
  lockPath = defaultLockPath(cwd),
  config: MetisConfig = DEFAULT_CONFIG,
  runtimeModel?: { provider?: string; id?: string }
): boolean {
  if (store.listActiveRules(0).length < 2) return false;
  if (isLockActive(lockPath, Date.now(), config.distiller.lockTtlMs)) return false;

  const workerPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "distiller-worker.ts");
  const args = [
    workerPath,
    "--mode",
    "consolidate",
    "--db",
    dbPath,
    "--cwd",
    cwd,
    "--lock",
    lockPath,
  ];
  if (runtimeModel?.provider) args.push("--provider", runtimeModel.provider);
  if (runtimeModel?.id) args.push("--model", runtimeModel.id);

  const child = spawn(process.execPath, args, {
    cwd,
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      PI_METIS_DISABLED: "1",
    },
  });
  child.unref();
  return true;
}
