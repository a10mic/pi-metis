import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildFtsQuery,
  getHeadSha,
  hashWatchedFiles,
  matchGlob,
  refreshStaleness,
  selectRulesForTurn,
} from "../src/injector.ts";
import { SkillStore } from "../src/skills.ts";
import { MetisStore } from "../src/store.ts";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metis-git-"));
  tempDirs.push(dir);
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("injector", () => {
  it("sanitizes prompts for FTS5 without syntax errors", () => {
    const q = buildFtsQuery("Fix pi-metis node:sqlite src/index.ts AND NOT OR error");
    expect(q).toBe('"fix" OR "metis" OR "node" OR "sqlite" OR "src" OR "index" OR "and" OR "not" OR "error"');
  });

  it("matches globs with negation", () => {
    expect(matchGlob("src/api/users.ts", "src/api/**,!src/api/legacy/**")).toBe(true);
    expect(matchGlob("src/api/legacy/old.ts", "src/api/**,!src/api/legacy/**")).toBe(false);
  });

  it("handles unborn git repos cleanly and detects staleness after commits", () => {
    const repo = makeTempRepo();
    expect(getHeadSha(repo)).toBe("none");

    const store = new MetisStore(":memory:");
    expect(refreshStaleness(store, repo)).toEqual({
      checked: 0,
      markedStale: 0,
      skillsMarkedStale: 0,
    });

    fs.writeFileSync(path.join(repo, "app.ts"), "export const x = 1;\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });
    const sha1 = getHeadSha(repo);
    expect(sha1).not.toBe("none");

    const rule = store.insertRule({
      content: "Check app.ts exports",
      scope_glob: "*.ts",
      git_sha: sha1,
      watched_files: ["app.ts"],
    });

    const skillsDir = fs.mkdtempSync(path.join(os.tmpdir(), "metis-skill-stale-"));
    tempDirs.push(skillsDir);
    const skillStore = new SkillStore(skillsDir);
    skillStore.createSkill({
      name: "app-check",
      description: "Verify app.ts",
      content: "Run node check",
      verify_cmd: "node -e 'process.exit(0)'",
      watched_files: ["app.ts"],
      git_sha: sha1,
    });

    fs.writeFileSync(path.join(repo, "app.ts"), "export const x = 2;\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-m", "change app"], { cwd: repo, stdio: "ignore" });
    const sha2 = getHeadSha(repo);

    const res = refreshStaleness(store, repo, undefined, skillStore);
    expect(res.markedStale).toBe(1);
    expect(res.skillsMarkedStale).toBe(1);
    expect(store.getRuleById(rule.id)?.status).toBe("stale");
    expect(skillStore.getSkill("app-check")?.status).toBe("stale");

    // Verifying skill re-anchors it to sha2 and restores active status
    const verifyRes = skillStore.verifySkill("app-check", repo, sha2);
    expect(verifyRes.passed).toBe(true);
    expect(verifyRes.skill?.status).toBe("active");
    expect(verifyRes.skill?.git_sha).toBe(sha2);
    store.close();
  });

  it("deduplicates injected rules per session and caps at 4 rules", () => {
    const store = new MetisStore(":memory:");
    const topics = [
      "Enable sqlite WAL mode for concurrent reads",
      "Use parameterized sqlite prepared statements",
      "Quote hyphenated tokens in sqlite FTS5 queries",
      "Set sqlite busy timeout to five seconds",
      "Run sqlite schema migrations on startup",
      "Vacuum sqlite database after bulk deletes",
    ];
    for (let i = 0; i < topics.length; i += 1) {
      store.insertRule({
        content: topics[i],
        scope_glob: "src/**",
        git_sha: "abc",
        confidence: 0.7 + i * 0.01,
      });
    }

    const injected = new Set<string>();
    const first = selectRulesForTurn(store, "sqlite query issue", ["src/store.ts"], injected);
    expect(first.rules).toHaveLength(4);
    expect(first.formatted).toContain("<learned_rules>");

    // Second turn in same session excludes already-injected rules
    const second = selectRulesForTurn(store, "sqlite query issue", ["src/store.ts"], injected);
    expect(second.rules).toHaveLength(2);

    // Compaction clears set so rules can be re-injected
    injected.clear();
    const afterCompact = selectRulesForTurn(store, "sqlite query issue", ["src/store.ts"], injected);
    expect(afterCompact.rules).toHaveLength(4);
    store.close();
  });

  it("surfaces matching stale rules for verification and includes policy hint when requested", () => {
    const store = new MetisStore(":memory:");
    const staleRule = store.insertRule({
      content: "Run custom db migrate before tests",
      scope_glob: "src/**",
      git_sha: "oldsha",
    });
    store.markRulesStale([staleRule.id]);

    const injected = new Set<string>();
    const res = selectRulesForTurn(store, "fix db", ["src/db.ts"], injected, undefined, true);
    expect(res.staleRules).toHaveLength(1);
    expect(res.formatted).toContain("<metis_policy>");
    expect(res.formatted).toContain("<stale_rules_to_verify>");
    expect(res.formatted).toContain(staleRule.id.slice(0, 8));
    store.close();
  });

  it("ranks empirically helpful rules above untested rules with equal confidence", () => {
    const store = new MetisStore(":memory:");
    const untested = store.insertRule({
      content: "Untested database convention",
      scope_glob: "src/**",
      git_sha: "abc",
      confidence: 0.6,
    });
    const proven = store.insertRule({
      content: "Proven database convention",
      scope_glob: "src/**",
      git_sha: "abc",
      confidence: 0.6,
    });

    store.incrementInjected([proven.id, proven.id, proven.id]);
    store.adjustConfidence(proven.id, 0, 3, 0);

    const injected = new Set<string>();
    const res = selectRulesForTurn(store, "database", ["src/db.ts"], injected);
    expect(res.rules[0].id).toBe(proven.id);
    expect(res.rules[1].id).toBe(untested.id);
    store.close();
  });

  it("detects blob-hash staleness in unborn repos and ignores reverted edits", () => {
    const repo = makeTempRepo();
    expect(getHeadSha(repo)).toBe("none");

    const filePath = path.join(repo, "config.ts");
    fs.writeFileSync(filePath, "export const port = 3000;\n");
    const hashes = hashWatchedFiles(repo, ["config.ts"]);

    const store = new MetisStore(":memory:");
    const rule = store.insertRule({
      content: "Server listens on port 3000",
      scope_glob: "config.ts",
      git_sha: "none",
      watched_files: ["config.ts"],
      file_hashes: hashes,
    });

    // Unchanged content -> stays active
    expect(refreshStaleness(store, repo).markedStale).toBe(0);

    // Edit content -> marked stale even with git_sha === 'none'
    fs.writeFileSync(filePath, "export const port = 4000;\n");
    expect(refreshStaleness(store, repo).markedStale).toBe(1);
    expect(store.getRuleById(rule.id)?.status).toBe("stale");

    // Re-anchor with new hashes -> active again
    store.reanchorRule(rule.id, "none", true, Date.now(), undefined, hashWatchedFiles(repo, ["config.ts"]));
    expect(store.getRuleById(rule.id)?.status).toBe("active");
    expect(refreshStaleness(store, repo).markedStale).toBe(0);
    store.close();
  });
});
