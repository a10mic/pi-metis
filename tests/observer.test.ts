import { describe, expect, it } from "vitest";
import { Observer } from "../src/observer.ts";
import { MetisStore } from "../src/store.ts";

describe("Observer", () => {
  it("records a verified episode on fail -> edit -> pass", () => {
    const store = new MetisStore(":memory:");
    const obs = new Observer(store, "sess-1", "/repo");

    obs.onToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      isError: true,
      content: [{ type: "text", text: "AssertionError: expected 1 to equal 2" }],
    });
    expect(obs.getState()).toBe("FAILING");

    obs.onToolResult({
      toolName: "edit",
      input: { path: "/repo/src/math.ts" },
      isError: false,
    });
    expect(obs.getState()).toBe("PATCHING");

    // Inspection command should not trigger VERIFIED_FIX
    obs.onToolResult({
      toolName: "bash",
      input: { command: "git status" },
      isError: false,
    });
    expect(obs.getState()).toBe("PATCHING");
    expect(store.listPendingEpisodes()).toHaveLength(0);

    // Real verifier pass triggers episode
    obs.onToolResult({
      toolName: "bash",
      input: { command: "npx vitest run src/math.test.ts" },
      isError: false,
    });
    expect(obs.getState()).toBe("IDLE");

    const pending = store.listPendingEpisodes();
    expect(pending).toHaveLength(1);
    expect(pending[0].edited_files).toEqual(["src/math.ts"]);
    store.close();
  });

  it("does not penalize injected rules on single TDD failure or user abort", () => {
    const store = new MetisStore(":memory:");
    const rule = store.insertRule({
      content: "Keep WAL enabled",
      scope_glob: "src/**",
      git_sha: "abc",
      confidence: 0.6,
    });

    const obs = new Observer(store, "sess-2", "/repo");
    obs.recordInjectedRules([rule.id]);

    // Single TDD failure followed by abort -> no penalty
    obs.onToolResult({
      toolName: "bash",
      input: { command: "npm test" },
      isError: true,
      content: "fail",
    });
    obs.onAgentEnd(true);
    expect(store.getRuleById(rule.id)?.confidence).toBe(0.6);

    // Repeated unresolved failures (>=2) -> penalized -0.15
    obs.recordInjectedRules([rule.id]);
    obs.onToolResult({ toolName: "bash", input: { command: "npm test" }, isError: true });
    obs.onToolResult({ toolName: "bash", input: { command: "npm test" }, isError: true });
    obs.onAgentEnd(false);
    expect(store.getRuleById(rule.id)?.confidence).toBe(0.45);
    store.close();
  });

  it("captures turn_reflection episodes on user corrections without bash failures", () => {
    const store = new MetisStore(":memory:");
    const obs = new Observer(store, "sess-3", "/repo");

    obs.onAgentEnd(false, [
      { role: "user", content: "No, always use pnpm instead of npm in this repo." },
      { role: "assistant", content: "Got it, I will use pnpm going forward." },
    ]);

    const pending = store.listPendingEpisodes();
    expect(pending).toHaveLength(1);
    expect(pending[0].kind).toBe("turn_reflection");
    expect(pending[0].fail_cmd).toBe("user_correction");
    expect(pending[0].fail_excerpt).toContain("pnpm");
    store.close();
  });
});
