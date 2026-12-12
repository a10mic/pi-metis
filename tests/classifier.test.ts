import { describe, expect, it } from "vitest";
import { classifyCommand } from "../src/classifier.ts";

describe("classifyCommand", () => {
  it("classifies standard verifier families", () => {
    expect(classifyCommand("npx vitest run tests/store.test.ts").family).toBe("test");
    expect(classifyCommand("tsc --noEmit").family).toBe("typecheck");
    expect(classifyCommand("npm run lint").family).toBe("lint");
    expect(classifyCommand("vite build").family).toBe("build");
  });

  it("classifies inspection commands as inspect", () => {
    expect(classifyCommand("ls -la src").family).toBe("inspect");
    expect(classifyCommand("git status").family).toBe("inspect");
    expect(classifyCommand("git diff --name-only HEAD~1").family).toBe("inspect");
    expect(classifyCommand("cat package.json").family).toBe("inspect");
  });

  it("picks the strongest verifier in compound chains", () => {
    const res = classifyCommand("npm run lint && npm test");
    expect(res.family).toBe("test");

    const res2 = classifyCommand("git status; npm run typecheck");
    expect(res2.family).toBe("typecheck");
  });

  it("preserves normalized signature for unclassified repo scripts", () => {
    const res = classifyCommand("./scripts/check.sh --fast");
    expect(res.family).toBe("unclassified");
    expect(res.signature).toBe("./scripts/check.sh");
  });
});
