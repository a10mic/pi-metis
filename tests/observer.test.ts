import { describe, expect, it } from "vitest";
import { Observer } from "../src/observer.ts";
import { MetisStore } from "../src/store.ts";

describe("Observer", () => {
  it("records a verified episode on fail -> edit -> pass", () => {
    const store = new MetisStore(":memory:");
    const obs = new Observer(store, "sess-1", "/repo");

    obs.onToolResult({
      toolName: "bash",
      input: { command: "just ci" },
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

    // Any subsequent passing command transitions to IDLE and lets the distiller LLM judge
    obs.onToolResult({
      toolName: "bash",
      input: { command: "just ci" },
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

  it("captures turn_reflection on turn errors unless savedInTurn is set", () => {
    const store = new MetisStore(":memory:");
    const obs = new Observer(store, "sess-3", "/repo");

    // If LLM already saved in this turn, skip redundant turn_reflection
    obs.onToolResult({ toolName: "bash", input: { command: "just ci" }, isError: true });
    obs.markSavedInTurn();
    obs.onAgentEnd(false, [
      { role: "user", content: "Fix the build" },
      { role: "assistant", content: "Saved rule and fixed." },
    ]);
    expect(store.listPendingEpisodes()).toHaveLength(0);

    // Unsaved turn with an error -> captures turn_reflection
    obs.onToolResult({ toolName: "bash", input: { command: "just ci" }, isError: true });
    obs.onAgentEnd(false, [
      { role: "user", content: "Why did just ci fail?" },
      { role: "assistant", content: "Missing env var FOO=1" },
    ]);

    const pending = store.listPendingEpisodes();
    expect(pending).toHaveLength(1);
    expect(pending[0].kind).toBe("turn_reflection");
    expect(pending[0].fail_cmd).toBe("turn_error");
    expect(pending[0].fail_excerpt).toContain("FOO=1");
    store.close();
  });
});
