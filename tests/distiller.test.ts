import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireLock,
  applyConsolidationOps,
  applyDistillationActions,
  parseConsolidationOutput,
  parseDistillationOutput,
  releaseLock,
} from "../src/distiller.ts";
import metisExtension from "../src/index.ts";
import { SkillStore } from "../src/skills.ts";
import { MetisStore } from "../src/store.ts";
import type { ExtensionAPI } from "../src/types.ts";

const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.PI_METIS_DISABLED;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("distiller & guards", () => {
  it("parses fenced JSON actions and applies create_rule + noop", () => {
    const raw = [
      "```json",
      JSON.stringify([
        {
          type: "create_rule",
          content: "Use --noEmit when running tsc in this repo",
          scope_glob: "tsconfig.json",
          watched_files: ["tsconfig.json"],
        },
        { type: "noop", reason: "transient typo" },
      ]),
      "```",
    ].join("\n");

    const actions = parseDistillationOutput(raw);
    expect(actions).toHaveLength(2);

    const store = new MetisStore(":memory:");
    const created = applyDistillationActions(store, actions, "deadbeef");
    expect(created).toBe(1);
    expect(store.listActiveRules(0)).toHaveLength(1);
    store.close();
  });

  it("prevents overlapping lock acquisition while active", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metis-lock-"));
    tempDirs.push(dir);
    const lockPath = path.join(dir, "distill.lock");

    expect(acquireLock(lockPath)).toBe(true);
    expect(acquireLock(lockPath)).toBe(false);
    releaseLock(lockPath);
    expect(acquireLock(lockPath)).toBe(true);
    releaseLock(lockPath);
  });

  it("short-circuits extension registration when PI_METIS_DISABLED=1", () => {
    process.env.PI_METIS_DISABLED = "1";
    let hookCount = 0;
    const fakePi: ExtensionAPI = {
      on() {
        hookCount += 1;
      },
      registerTool() {
        hookCount += 1;
      },
      registerCommand() {
        hookCount += 1;
      },
    };

    metisExtension(fakePi);
    expect(hookCount).toBe(0);
  });

  it("applies draft_skill actions into SkillStore (create and append)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metis-distill-skill-"));
    tempDirs.push(dir);
    const store = new MetisStore(":memory:");
    const skillStore = new SkillStore(dir);

    const raw = JSON.stringify([
      {
        type: "draft_skill",
        name: "release-check",
        description: "Pre-release verification workflow",
        content: "1. Run npm run typecheck\n2. Run npm test",
        verify_cmd: "npm test",
      },
    ]);

    const actions = parseDistillationOutput(raw);
    expect(actions).toHaveLength(1);
    expect(applyDistillationActions(store, actions, "sha1", [], skillStore)).toBe(1);

    const created = skillStore.getSkill("release-check");
    expect(created?.verify_cmd).toBe("npm test");
    expect(created?.body).toContain("1. Run npm run typecheck");

    // Second draft_skill with same name appends cleanly instead of overwriting
    const raw2 = JSON.stringify([
      {
        type: "draft_skill",
        name: "release-check",
        description: "Pre-release verification workflow",
        content: "3. Verify git status is clean",
      },
    ]);
    applyDistillationActions(store, parseDistillationOutput(raw2), "sha2", [], skillStore);
    const updated = skillStore.getSkill("release-check");
    expect(updated?.body).toContain("1. Run npm run typecheck");
    expect(updated?.body).toContain("3. Verify git status is clean");
    store.close();
  });

  it("parses and applies semantic consolidation ops", () => {
    const store = new MetisStore(":memory:");
    const r1 = store.insertRule({
      content: "Use vitest before committing",
      scope_glob: "src/**",
      git_sha: "sha1",
      confidence: 0.7,
    });
    const r2 = store.insertRule({
      content: "Run npm test prior to git commit",
      scope_glob: "src/**",
      git_sha: "sha1",
      confidence: 0.5,
    });

    const raw = JSON.stringify([
      {
        merge_ids: [r1.id.slice(0, 8), r2.id.slice(0, 8)],
        merged_content: "Always run npm test (vitest) before committing",
        scope_glob: "src/**",
        reason: "semantically duplicate test rules",
      },
    ]);

    const ops = parseConsolidationOutput(raw);
    expect(ops).toHaveLength(1);
    expect(applyConsolidationOps(store, ops, "sha2")).toBe(1);

    const active = store.listActiveRules(0);
    expect(active).toHaveLength(1);
    expect(active[0].content).toBe("Always run npm test (vitest) before committing");

    const archivedR2 = store.getRuleById(r2.id);
    expect(archivedR2?.status).toBe("archived");
    expect(archivedR2?.archive_reason).toContain("consolidated into");
    store.close();
  });
});
