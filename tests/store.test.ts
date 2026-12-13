import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ARCHIVE_CONFIDENCE_THRESHOLD, MAX_RULE_CHARS, MetisStore } from "../src/store.ts";

const tempDirs: string[] = [];

function createTempStore(): MetisStore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metis-store-"));
  tempDirs.push(dir);
  return new MetisStore(path.join(dir, "metis.sqlite"));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("MetisStore", () => {
  it("creates rules, syncs FTS5, and enforces character cap", () => {
    const store = createTempStore();
    const longRule = "Use node:sqlite DatabaseSync with WAL mode ".repeat(10);
    const rule = store.insertRule({
      content: longRule,
      scope_glob: "src/**/*.ts",
      git_sha: "abc1234",
      watched_files: ["src/store.ts"],
    });

    expect(rule.content.length).toBeLessThanOrEqual(MAX_RULE_CHARS);
    const hits = store.searchRulesFts('"DatabaseSync"', 0.4, 5);
    expect(hits.map((h) => h.id)).toContain(rule.id);
    store.close();
  });

  it("auto-archives rules when confidence drops below threshold", () => {
    const store = createTempStore();
    const rule = store.insertRule({
      content: "Run migrations before seeding",
      scope_glob: "db/**",
      git_sha: "abc1234",
      confidence: 0.35,
    });

    const updated = store.adjustConfidence(rule.id, -0.15, 0, 1);
    expect(updated?.confidence).toBeLessThan(ARCHIVE_CONFIDENCE_THRESHOLD);
    expect(updated?.status).toBe("archived");
    store.close();
  });

  it("consolidates near-duplicate rules and throttles auto-prune to 24h", () => {
    const store = createTempStore();
    const r1 = store.insertRule({
      content: "Always use pnpm instead of npm in this repo",
      scope_glob: "*",
      git_sha: "sha1",
    });
    const r2 = store.insertRule({
      content: "Always use pnpm instead of npm inside this repo",
      scope_glob: "*",
      git_sha: "sha2",
    });

    expect(r2.id).toBe(r1.id);
    expect(store.listActiveRules(0)).toHaveLength(1);

    const now = 1_700_000_000_000;
    expect(store.maybeAutoPrune(now)).not.toBeNull();
    expect(store.maybeAutoPrune(now + 60_000)).toBeNull();
    expect(store.maybeAutoPrune(now + 24 * 60 * 60 * 1000)).not.toBeNull();

    const md = store.exportMarkdown();
    expect(md).toContain("# pi-metis Memory Snapshot");
    expect(md).toContain("Always use pnpm instead of npm inside this repo");
    store.close();
  });

  it("records superseded_by history on updateRule and archive_reason on reanchorRule", () => {
    const store = createTempStore();
    const orig = store.insertRule({
      content: "Use npm for installs",
      scope_glob: "*",
      git_sha: "sha1",
    });

    const updated = store.updateRule(orig.id, {
      content: "Use pnpm for installs",
      reason: "migrated to pnpm",
    });
    expect(updated?.id).toBe(orig.id);
    expect(updated?.content).toBe("Use pnpm for installs");

    const all = store.listAllRules();
    const retired = all.find((r) => r.status === "archived" && r.superseded_by === orig.id);
    expect(retired?.content).toBe("Use npm for installs");
    expect(retired?.archive_reason).toBe("migrated to pnpm");

    store.reanchorRule(orig.id, "sha2", false, Date.now(), "no longer needed");
    expect(store.getRuleById(orig.id)?.archive_reason).toBe("no longer needed");

    // Old distilled episodes and archived rules are purged after 90 days
    const oldTime = 1_000_000;
    const oldEp = store.insertEpisode(
      {
        session_id: "s-old",
        fail_cmd: "test",
        fail_excerpt: "err",
        edited_files: [],
        pass_cmd: "test",
      },
      oldTime
    );
    store.markEpisodesDistilled([oldEp.id]);
    const pruneRes = store.pruneRules(30, oldTime + 91 * 24 * 60 * 60 * 1000, 90);
    expect(pruneRes.purgedEpisodes).toBe(1);
    store.close();
  });
});
