import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import metisExtension from "../src/index.ts";
import type { ExtensionAPI, RegisteredTool } from "../src/types.ts";

const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.PI_METIS_HOME;
  delete process.env.PI_METIS_DB_PATH;
  delete process.env.PI_METIS_GLOBAL_DB_PATH;
  delete process.env.PI_METIS_SKILLS_DIR;
  delete process.env.PI_METIS_GLOBAL_SKILLS_DIR;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("central LLM tools (metis_remember, metis_recall, metis_forget)", () => {
  it("allows the central LLM to remember, recall, and forget rules", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metis-tools-"));
    tempDirs.push(dir);
    process.env.PI_METIS_HOME = dir;
    process.env.PI_METIS_DB_PATH = path.join(dir, "metis.sqlite");
    process.env.PI_METIS_GLOBAL_DB_PATH = path.join(dir, "global.sqlite");
    process.env.PI_METIS_SKILLS_DIR = path.join(dir, "skills");
    process.env.PI_METIS_GLOBAL_SKILLS_DIR = path.join(dir, "global-skills");

    const tools = new Map<string, RegisteredTool<any>>();
    const handlers = new Map<string, Array<(e: any, c: any) => any>>();
    const commands = new Map<string, (args: string, ctx: any) => any>();
    const fakePi: ExtensionAPI = {
      on(event, handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      registerTool(tool) {
        tools.set(tool.name, tool);
      },
      registerCommand(name, cmd) {
        commands.set(name, cmd.handler);
      },
    };

    metisExtension(fakePi);

    expect(tools.has("metis_remember")).toBe(true);
    expect(tools.has("metis_recall")).toBe(true);
    expect(tools.has("metis_forget")).toBe(true);
    expect(tools.has("metis_verify_rule")).toBe(true);
    expect(tools.has("metis_skill_manage")).toBe(true);
    expect(tools.has("metis_session_search")).toBe(true);
    expect(tools.has("metis_distill")).toBe(true);

    const rememberRes = await tools.get("metis_remember")!.execute(
      "call-1",
      {
        content: "Always use pnpm instead of npm in this repo",
        scope_glob: "*",
        pinned: true,
      },
      undefined,
      undefined,
      { cwd: dir }
    );
    const savedText = rememberRes.content[0].text;
    expect(savedText).toContain("pinned");

    const idMatch = savedText.match(/\[([a-f0-9]{8})\]/);
    expect(idMatch).not.toBeNull();
    const prefix = idMatch![1];

    // Refine rule in-place via replace_id
    const replaceRes = await tools.get("metis_remember")!.execute(
      "call-1b",
      {
        replace_id: prefix,
        content: "Always use pnpm (v9+) instead of npm in this repo",
      },
      undefined,
      undefined,
      { cwd: dir }
    );
    expect(replaceRes.content[0].text).toContain("Updated rule");
    expect(replaceRes.content[0].text).toContain("v9+");

    // Export snapshot via /metis export
    let notified = "";
    await commands.get("metis")!("export", {
      cwd: dir,
      ui: { notify: (m: string) => (notified = m) },
    });
    expect(notified).toContain(".MEMORY.md");
    expect(fs.existsSync(path.join(dir, "metis.MEMORY.md"))).toBe(true);

    // Interactive model picker via /metis model
    let selectOptions: string[] = [];
    await commands.get("metis")!("model", {
      cwd: dir,
      modelRegistry: {
        getAvailable: () => [
          { provider: "openrouter", id: "openrouter/free" },
          { provider: "anthropic", id: "claude-haiku" },
        ],
      },
      ui: {
        select: async (_title: string, opts: string[]) => {
          selectOptions = opts;
          return "openrouter — openrouter/free";
        },
        notify: (m: string) => (notified = m),
      },
    });
    expect(selectOptions).toContain("openrouter — openrouter/free");
    expect(notified).toContain("openrouter/openrouter/free");
    const savedCfg = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf-8"));
    expect(savedCfg.distiller.provider).toBe("openrouter");
    expect(savedCfg.distiller.model).toBe("openrouter/free");

    const recallRes = await tools.get("metis_recall")!.execute(
      "call-2",
      { query: "pnpm" },
      undefined,
      undefined,
      { cwd: dir }
    );
    expect(recallRes.content[0].text).toContain("Always use pnpm (v9+)");

    const forgetRes = await tools.get("metis_forget")!.execute(
      "call-3",
      { id: prefix },
      undefined,
      undefined,
      { cwd: dir }
    );
    expect(forgetRes.content[0].text).toContain(`Archived rule [${prefix}]`);

    const recallAfter = await tools.get("metis_recall")!.execute(
      "call-4",
      { query: "pnpm" },
      undefined,
      undefined,
      { cwd: dir }
    );
    expect(recallAfter.content[0].text).toContain("No matching rules");

    // Global tier rule
    const globalRes = await tools.get("metis_remember")!.execute(
      "call-5",
      {
        content: "Prefer concise TypeScript responses",
        tier: "global",
        pinned: true,
      },
      undefined,
      undefined,
      { cwd: dir }
    );
    expect(globalRes.content[0].text).toContain("global");

    const recallGlobal = await tools.get("metis_recall")!.execute(
      "call-6",
      { query: "TypeScript" },
      undefined,
      undefined,
      { cwd: dir }
    );
    expect(recallGlobal.content[0].text).toContain("Prefer concise TypeScript responses");

    // Skill management tool
    const skillCreate = await tools.get("metis_skill_manage")!.execute(
      "call-7",
      {
        action: "create",
        name: "lint-check",
        description: "Run project linter",
        content: "Run npm run typecheck",
        verify_cmd: "node -e 'process.exit(0)'",
      },
      undefined,
      undefined,
      { cwd: dir }
    );
    expect(skillCreate.content[0].text).toContain("Created skill 'lint-check'");

    // Global skill creation & listing
    const globalSkillCreate = await tools.get("metis_skill_manage")!.execute(
      "call-8",
      {
        action: "create",
        tier: "global",
        name: "git-rebase",
        description: "Safe interactive rebase workflow",
        content: "1. Create backup branch\n2. Rebase",
      },
      undefined,
      undefined,
      { cwd: dir }
    );
    expect(globalSkillCreate.content[0].text).toContain("Created global skill 'git-rebase'");

    const listSkillsRes = await tools.get("metis_skill_manage")!.execute(
      "call-9",
      { action: "list" },
      undefined,
      undefined,
      { cwd: dir }
    );
    expect(listSkillsRes.content[0].text).toContain("lint-check");
    expect(listSkillsRes.content[0].text).toContain("git-rebase (global");

    const distillRes = await tools.get("metis_distill")!.execute(
      "call-10",
      {},
      undefined,
      undefined,
      { cwd: dir }
    );
    expect(distillRes.content[0].text).toContain("No pending episodes");

    // Clean shutdown
    for (const h of handlers.get("session_shutdown") ?? []) {
      h({}, { cwd: dir });
    }
  });
});
