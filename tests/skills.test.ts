import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_SKILL_CHARS, SkillStore } from "../src/skills.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("SkillStore", () => {
  it("creates, patches, redacts secrets, and enforces 15KB cap", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metis-skills-"));
    tempDirs.push(dir);
    const store = new SkillStore(dir);

    const created = store.createSkill({
      name: "DB Migration Workflow",
      description: "Steps to run drizzle migrations safely",
      content: "1. Run drizzle-kit generate\n2. Token: sk-proj-1234567890abcdefghijklmnop",
      verify_cmd: "node -e 'process.exit(0)'",
      git_sha: "abc1234",
    });

    expect(created.name).toBe("db-migration-workflow");
    expect(created.body).not.toContain("sk-proj-1234567890");
    expect(created.body).toContain("[REDACTED_KEY]");

    const patched = store.patchSkill(
      "db-migration-workflow",
      "drizzle-kit generate",
      "pnpm drizzle-kit generate",
      "def5678"
    );
    expect(patched?.body).toContain("pnpm drizzle-kit generate");
    expect(patched?.git_sha).toBe("def5678");

    const huge = store.createSkill({
      name: "huge-skill",
      description: "Big",
      content: "x".repeat(MAX_SKILL_CHARS + 5000),
      git_sha: "abc",
    });
    expect(fs.readFileSync(huge.filePath, "utf-8").length).toBeLessThanOrEqual(MAX_SKILL_CHARS);
  });

  it("executes verify_cmd and adjusts confidence accordingly", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metis-skill-verify-"));
    tempDirs.push(dir);
    const store = new SkillStore(dir);

    store.createSkill({
      name: "pass-skill",
      description: "Passes",
      content: "Step 1",
      verify_cmd: "node -e 'process.exit(0)'",
      git_sha: "abc",
    });
    const passRes = store.verifySkill("pass-skill", dir);
    expect(passRes.passed).toBe(true);
    expect(passRes.skill?.confidence).toBe(0.7);

    store.createSkill({
      name: "fail-skill",
      description: "Fails",
      content: "Step 1",
      verify_cmd: "node -e 'process.exit(1)'",
      git_sha: "abc",
    });
    const failRes = store.verifySkill("fail-skill", dir);
    expect(failRes.passed).toBe(false);
    expect(failRes.skill?.confidence).toBe(0.45);
  });
});
