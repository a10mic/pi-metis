import { execFileSync } from "node:child_process";
import { DEFAULT_CONFIG, type MetisConfig } from "./config.ts";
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
    const out = execFileSync("git", ["status", "--porcelain"], {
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

export function refreshStaleness(
  store: MetisStore,
  repoRoot: string,
  config: MetisConfig = DEFAULT_CONFIG
): { checked: number; markedStale: number } {
  const headSha = getHeadSha(repoRoot);
  if (headSha === "none") {
    return { checked: 0, markedStale: 0 };
  }

  const activeRules = store.listActiveRules(0);
  if (activeRules.length === 0) {
    return { checked: 0, markedStale: 0 };
  }

  const lockfiles = new Set(config.injector.lockfiles);
  const dirtyFiles = getDirtyFiles(repoRoot);
  const diffCache = new Map<string, Set<string>>();
  const staleIds: string[] = [];

  for (const rule of activeRules) {
    if (!rule.git_sha || rule.git_sha === "none") continue;

    let changed = diffCache.get(rule.git_sha);
    if (!changed) {
      changed =
        rule.git_sha === headSha
          ? new Set<string>()
          : getChangedFilesSince(repoRoot, rule.git_sha);
      diffCache.set(rule.git_sha, changed);
    }

    const combined = new Set([...changed, ...dirtyFiles]);
    if (combined.size === 0) continue;

    const lockfileChanged = Array.from(combined).some((f) =>
      lockfiles.has(f.split("/").pop() ?? f)
    );
    const watchedChanged = rule.watched_files.some((wf) => combined.has(wf));

    if (lockfileChanged || watchedChanged) {
      staleIds.push(rule.id);
    }
  }

  const markedStale = store.markRulesStale(staleIds);
  return { checked: activeRules.length, markedStale };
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
  "<metis_policy>\nUse metis_remember to save user preferences or non-obvious repo conventions, metis_recall to search past rules, and metis_verify_rule to confirm or archive stale rules.\n</metis_policy>";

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
  includePolicyHint = false
): SelectionResult {
  const minConf = config.injector.minConfidence;
  const active = store.listActiveRules(minConf);
  const ftsQuery = active.length > 0 ? buildFtsQuery(prompt) : null;
  const ftsMatches = ftsQuery ? store.searchRulesFts(ftsQuery, minConf, 10) : [];
  const ftsIds = new Set(ftsMatches.map((r) => r.id));

  const scored: Array<{ rule: Rule; score: number }> = [];

  for (const rule of active) {
    if (injectedInSession.has(rule.id)) continue;

    const isGlobal = rule.scope_glob === "*";
    const matchesActiveFile =
      !isGlobal && activeFiles.some((f) => matchGlob(f, rule.scope_glob));
    const matchesFts = ftsIds.has(rule.id);

    if (
      !rule.pinned &&
      !matchesActiveFile &&
      !matchesFts &&
      !(isGlobal && activeFiles.length === 0)
    ) {
      continue;
    }

    let score = rule.confidence;
    if (rule.pinned) score += 3.0;
    if (matchesActiveFile) score += 2.0;
    else if (isGlobal) score += 0.5;
    if (matchesFts) score += 1.0;

    scored.push({ rule, score });
  }

  scored.sort((a, b) => b.score - a.score);

  const selected: Rule[] = [];
  const lines: string[] = [];
  let charBudget = "<learned_rules>\n</learned_rules>".length;

  for (const { rule } of scored) {
    if (selected.length >= config.injector.maxInjectedRules) break;
    const pinTag = rule.pinned ? ", pinned" : "";
    const line = `- [${rule.id.slice(0, 8)}] (${rule.scope_glob}, conf=${rule.confidence.toFixed(2)}${pinTag}): ${rule.content}`;
    if (charBudget + line.length + 1 > config.injector.maxInjectedChars) break;

    selected.push(rule);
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
    const selectedIds = selected.map((r) => r.id);
    for (const id of selectedIds) {
      injectedInSession.add(id);
    }
    store.incrementInjected(selectedIds);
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
    rules: selected,
    staleRules,
    formatted: blocks.length > 0 ? blocks.join("\n\n") : null,
  };
}

/**
 * Active recall helper for the `metis_recall` tool: searches rules via FTS5 or
 * lists matching active/stale rules by scope.
 */
export function recallRules(
  store: MetisStore,
  query?: string,
  scopePath?: string,
  includeStale = false,
  limit = 10
): Rule[] {
  const ftsQuery = query ? buildFtsQuery(query) : null;
  let candidates: Rule[] = ftsQuery
    ? store.searchRulesFts(ftsQuery, 0, limit * 2)
    : store.listActiveRules(0);

  if (includeStale) {
    const stale = store.listAllRules().filter((r) => r.status === "stale");
    const seen = new Set(candidates.map((r) => r.id));
    for (const r of stale) {
      if (!seen.has(r.id)) candidates.push(r);
    }
  }

  if (scopePath) {
    candidates = candidates.filter(
      (r) => r.scope_glob === "*" || matchGlob(scopePath, r.scope_glob)
    );
  }

  return candidates.slice(0, limit);
}
