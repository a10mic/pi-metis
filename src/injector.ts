import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_CONFIG, type MetisConfig } from "./config.ts";
import type { SkillStore } from "./skills.ts";
import type { MetisStore, Rule } from "./store.ts";

export const MAX_INJECTED_RULES = DEFAULT_CONFIG.injector.maxInjectedRules;
export const MAX_INJECTED_CHARS = DEFAULT_CONFIG.injector.maxInjectedChars;

export function getHeadSha(repoRoot: string): string {
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || "none";
  } catch {
    return "none";
  }
}

function getDirtyFiles(repoRoot: string): Set<string> {
  const dirty = new Set<string>();
  try {
    const out = execFileSync("git", ["status", "--porcelain", "-u"], {
      cwd: repoRoot,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of out.split("\n")) {
      if (line.length >= 4) {
        const file = line.slice(3).trim().split(" -> ").pop() ?? "";
        if (file) dirty.add(file);
      }
    }
  } catch {
    // Non-git directory
  }
  return dirty;
}

function getChangedFilesSince(repoRoot: string, fromSha: string): Set<string> {
  const changed = new Set<string>();
  try {
    const out = execFileSync("git", ["diff", "--name-only", `${fromSha}..HEAD`], {
      cwd: repoRoot,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of out.split("\n")) {
      const trimmed = line.trim();
      if (trimmed) changed.add(trimmed);
    }
  } catch {
    // Shallow clone or rewritten history
  }
  return changed;
}

export function hashWatchedFiles(repoRoot: string, files: string[]): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const rel of files) {
    const trimmed = rel.trim();
    if (!trimmed) continue;
    const full = path.resolve(repoRoot, trimmed);
    try {
      const stat = fs.statSync(full);
      if (stat.isFile()) {
        hashes[trimmed] = createHash("sha256")
          .update(fs.readFileSync(full))
          .digest("hex")
          .slice(0, 16);
      } else {
        hashes[trimmed] = "missing";
      }
    } catch {
      hashes[trimmed] = "missing";
    }
  }
  return hashes;
}

function hasBlobHashDrift(
  repoRoot: string,
  savedHashes: Record<string, string>,
  currentCache: Map<string, string>
): boolean {
  for (const [file, saved] of Object.entries(savedHashes)) {
    let current = currentCache.get(file);
    if (current === undefined) {
      current = hashWatchedFiles(repoRoot, [file])[file] ?? "missing";
      currentCache.set(file, current);
    }
    if (current !== saved) return true;
  }
  return false;
}

export function refreshStaleness(
  store: MetisStore,
  repoRoot: string,
  config: MetisConfig = DEFAULT_CONFIG,
  skillStore?: SkillStore
): { checked: number; markedStale: number; skillsMarkedStale: number } {
  const activeRules = store.listActiveRules(0);
  const activeSkills = skillStore
    ? skillStore.listSkills().filter((s) => s.status === "active")
    : [];

  if (activeRules.length === 0 && activeSkills.length === 0) {
    return { checked: 0, markedStale: 0, skillsMarkedStale: 0 };
  }

  const headSha = getHeadSha(repoRoot);
  const lockfiles = new Set(config.injector.lockfiles);
  const dirtyFiles = headSha === "none" ? new Set<string>() : getDirtyFiles(repoRoot);
  const diffCache = new Map<string, Set<string>>();
  const hashCache = new Map<string, string>();

  const getCombinedChanges = (sha: string): Set<string> => {
    if (headSha === "none" || !sha || sha === "none") return new Set<string>();
    let changed = diffCache.get(sha);
    if (!changed) {
      changed = sha === headSha ? new Set<string>() : getChangedFilesSince(repoRoot, sha);
      diffCache.set(sha, changed);
    }
    return new Set([...changed, ...dirtyFiles]);
  };

  const staleIds: string[] = [];
  for (const rule of activeRules) {
    const hasHashes = Object.keys(rule.file_hashes).length > 0;
    if (hasHashes && hasBlobHashDrift(repoRoot, rule.file_hashes, hashCache)) {
      staleIds.push(rule.id);
      continue;
    }

    const combined = getCombinedChanges(rule.git_sha);
    if (combined.size === 0) continue;

    const lockfileChanged = Array.from(combined).some((f) =>
      lockfiles.has(f.split("/").pop() ?? f)
    );
    const watchedChanged =
      !hasHashes && rule.watched_files.some((wf) => combined.has(wf));

    if (lockfileChanged || watchedChanged) {
      staleIds.push(rule.id);
    }
  }

  const staleSkillNames: string[] = [];
  for (const skill of activeSkills) {
    const hasHashes = Object.keys(skill.file_hashes).length > 0;
    if (hasHashes && hasBlobHashDrift(repoRoot, skill.file_hashes, hashCache)) {
      staleSkillNames.push(skill.name);
      continue;
    }

    const combined = getCombinedChanges(skill.git_sha);
    if (combined.size === 0) continue;

    const lockfileChanged = Array.from(combined).some((f) =>
      lockfiles.has(f.split("/").pop() ?? f)
    );
    const watchedChanged =
      !hasHashes && skill.watched_files.some((wf) => combined.has(wf));

    if (lockfileChanged || watchedChanged) {
      staleSkillNames.push(skill.name);
    }
  }

  const markedStale = store.markRulesStale(staleIds);
  const skillsMarkedStale = skillStore ? skillStore.markSkillsStale(staleSkillNames) : 0;
  return { checked: activeRules.length, markedStale, skillsMarkedStale };
}

function globToRegex(glob: string): RegExp {
  let regex = "^";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
        } else {
          regex += ".*";
          i += 2;
        }
      } else {
        regex += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

/**
 * Matches a relative file path against comma-separated glob patterns,
 * supporting `!` negation (e.g. `src/api/**,!src/api/legacy/**`).
 */
export function matchGlob(filePath: string, patternSpec: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = patternSpec
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length === 0) return false;

  const positives = parts.filter((p) => !p.startsWith("!"));
  const negatives = parts.filter((p) => p.startsWith("!")).map((p) => p.slice(1).trim());

  const matchedPositive =
    positives.length === 0 || positives.some((p) => globToRegex(p).test(normalized));
  if (!matchedPositive) return false;

  return !negatives.some((p) => globToRegex(p).test(normalized));
}

/**
 * Safely converts a user prompt into an FTS5 OR query, stripping punctuation
 * and quoting tokens so FTS5 reserved operators (`AND`, `OR`, `NOT`, `NEAR`)
 * never cause syntax errors. Relevance weighting is left to FTS5 BM25.
 */
export function buildFtsQuery(prompt: string): string | null {
  const matches = prompt.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? [];
  const unique: string[] = [];
  const seen = new Set<string>();

  for (const token of matches) {
    if (seen.has(token)) continue;
    seen.add(token);
    unique.push(`"${token}"`);
    if (unique.length >= 16) break;
  }

  return unique.length > 0 ? unique.join(" OR ") : null;
}

export const METIS_POLICY_HINT =
  "<metis_policy>\nUse metis_remember to save user preferences or non-obvious repo conventions, metis_recall to search past rules, metis_verify_rule to confirm or archive stale rules, and metis_skill_manage to save reusable multi-step workflows.\n</metis_policy>";

export interface SelectionResult {
  rules: Rule[];
  staleRules: Rule[];
  formatted: string | null;
}

export function selectRulesForTurn(
  store: MetisStore,
  prompt: string,
  activeFiles: string[],
  injectedInSession: Set<string>,
  config: MetisConfig = DEFAULT_CONFIG,
  includePolicyHint = false,
  globalStore: MetisStore | null = null
): SelectionResult {
  const minConf = config.injector.minConfidence;
  const projectActive = store.listActiveRules(minConf);
  const globalActive = globalStore ? globalStore.listActiveRules(minConf) : [];
  const ftsQuery =
    projectActive.length > 0 || globalActive.length > 0 ? buildFtsQuery(prompt) : null;
  const ftsIds = new Set<string>();
  if (ftsQuery) {
    for (const r of store.searchRulesFts(ftsQuery, minConf, 10)) ftsIds.add(r.id);
    if (globalStore) {
      for (const r of globalStore.searchRulesFts(ftsQuery, minConf, 10)) ftsIds.add(r.id);
    }
  }

  const scored: Array<{ rule: Rule; score: number; isGlobalTier: boolean }> = [];

  const scorePool = (pool: Rule[], isGlobalTier: boolean) => {
    for (const rule of pool) {
      if (injectedInSession.has(rule.id)) continue;

      const isGlobalScope = rule.scope_glob === "*";
      const matchesActiveFile =
        !isGlobalScope && activeFiles.some((f) => matchGlob(f, rule.scope_glob));
      const matchesFts = ftsIds.has(rule.id);

      if (
        !rule.pinned &&
        !matchesActiveFile &&
        !matchesFts &&
        !(isGlobalScope && activeFiles.length === 0)
      ) {
        continue;
      }

      let score = rule.confidence;
      if (rule.times_injected > 0) {
        const helpRate = Math.min(1, rule.times_helped / rule.times_injected);
        const failRate = Math.min(1, rule.times_failed / rule.times_injected);
        score += helpRate * 0.5 - failRate * 0.5;
      }
      if (rule.pinned) score += 3.0;
      if (matchesActiveFile) score += 2.0;
      else if (isGlobalScope) score += 0.5;
      if (matchesFts) score += 1.0;

      scored.push({ rule, score, isGlobalTier });
    }
  };

  scorePool(projectActive, false);
  scorePool(globalActive, true);

  scored.sort((a, b) => b.score - a.score);

  const selected: Array<{ rule: Rule; isGlobalTier: boolean }> = [];
  const lines: string[] = [];
  let charBudget = "<learned_rules>\n</learned_rules>".length;

  for (const item of scored) {
    if (selected.length >= config.injector.maxInjectedRules) break;
    const { rule, isGlobalTier } = item;
    const pinTag = rule.pinned ? ", pinned" : "";
    const tierTag = isGlobalTier ? ", global" : "";
    const line = `- [${rule.id.slice(0, 8)}] (${rule.scope_glob}, conf=${rule.confidence.toFixed(2)}${pinTag}${tierTag}): ${rule.content}`;
    if (charBudget + line.length + 1 > config.injector.maxInjectedChars) break;

    selected.push(item);
    lines.push(line);
    charBudget += line.length + 1;
  }

  // Surface up to 2 scoped stale rules so the agent can verify/archive via metis_verify_rule
  const staleRules: Rule[] = [];
  if (activeFiles.length > 0) {
    const allStale = store
      .listAllRules()
      .filter((r) => r.status === "stale" && !injectedInSession.has(r.id));
    for (const r of allStale) {
      if (staleRules.length >= 2) break;
      if (r.scope_glob === "*" || activeFiles.some((f) => matchGlob(f, r.scope_glob))) {
        staleRules.push(r);
        injectedInSession.add(r.id);
      }
    }
  }

  if (selected.length > 0) {
    const projectSelectedIds = selected.filter((s) => !s.isGlobalTier).map((s) => s.rule.id);
    const globalSelectedIds = selected.filter((s) => s.isGlobalTier).map((s) => s.rule.id);
    for (const { rule } of selected) {
      injectedInSession.add(rule.id);
    }
    store.incrementInjected(projectSelectedIds);
    if (globalStore) {
      globalStore.incrementInjected(globalSelectedIds);
    }
  }

  const blocks: string[] = [];
  if (includePolicyHint) {
    blocks.push(METIS_POLICY_HINT);
  }
  if (lines.length > 0) {
    blocks.push(`<learned_rules>\n${lines.join("\n")}\n</learned_rules>`);
  }
  if (staleRules.length > 0) {
    const staleLines = staleRules.map(
      (r) => `- [${r.id.slice(0, 8)}] (${r.scope_glob}): ${r.content}`
    );
    blocks.push(
      `<stale_rules_to_verify>\nVerify with metis_verify_rule(id, still_valid) if relevant:\n${staleLines.join("\n")}\n</stale_rules_to_verify>`
    );
  }

  return {
    rules: selected.map((s) => s.rule),
    staleRules,
    formatted: blocks.length > 0 ? blocks.join("\n\n") : null,
  };
}

/**
 * Active recall helper for the `metis_recall` tool: searches rules via FTS5 or
 * lists matching active/stale rules by scope across project and global stores.
 */
export function recallRules(
  store: MetisStore,
  query?: string,
  scopePath?: string,
  includeStale = false,
  limit = 10,
  globalStore: MetisStore | null = null
): Rule[] {
  const ftsQuery = query ? buildFtsQuery(query) : null;
  const collectFrom = (target: MetisStore): Rule[] => {
    const base = ftsQuery
      ? target.searchRulesFts(ftsQuery, 0, limit * 2)
      : target.listActiveRules(0);
    if (!includeStale) return base;
    const stale = target.listAllRules().filter((r) => r.status === "stale");
    const seen = new Set(base.map((r) => r.id));
    for (const r of stale) {
      if (!seen.has(r.id)) base.push(r);
    }
    return base;
  };

  let candidates: Rule[] = [
    ...collectFrom(store),
    ...(globalStore ? collectFrom(globalStore) : []),
  ];

  if (scopePath) {
    candidates = candidates.filter(
      (r) => r.scope_glob === "*" || matchGlob(scopePath, r.scope_glob)
    );
  }

  return candidates.slice(0, limit);
}
