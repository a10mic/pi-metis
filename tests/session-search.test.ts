import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { searchSessionAnchors } from "../src/session-search.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("searchSessionAnchors", () => {
  it("finds matching session lines scoped by cwd and skips thinking/tool_result dumps", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "metis-sess-"));
    tempDirs.push(dir);

    const sessA = path.join(dir, "repo-a.jsonl");
    fs.writeFileSync(
      sessA,
      [
        JSON.stringify({ type: "session", id: "sess-aaa11111", cwd: "/repos/alpha" }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-12T10:00:00Z",
          message: {
            role: "user",
            content: [{ type: "text", text: "Should we use refresh tokens?" }],
          },
        }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-12T10:00:05Z",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", text: "secret internal thinking about JWT" },
              { type: "text", text: "Yes, use JWT refresh rotation with Redis." },
            ],
          },
        }),
      ].join("\n")
    );

    const sessB = path.join(dir, "repo-b.jsonl");
    fs.writeFileSync(
      sessB,
      [
        JSON.stringify({ type: "session", id: "sess-bbb22222", cwd: "/repos/beta" }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-12T11:00:00Z",
          message: {
            role: "user",
            content: [{ type: "text", text: "JWT token in beta repo" }],
          },
        }),
      ].join("\n")
    );

    const scoped = searchSessionAnchors({
      query: "JWT refresh",
      sessionsDir: dir,
      cwd: "/repos/alpha",
    });
    expect(scoped).toHaveLength(2);
    expect(scoped.every((a) => a.sessionId === "sess-aaa11111")).toBe(true);
    expect(scoped[0].snippet).not.toContain("secret internal thinking");
    expect(scoped[0].line).toBe(3); // exact phrase match ranks first

    const globalHits = searchSessionAnchors({
      query: "JWT",
      sessionsDir: dir,
    });
    expect(globalHits).toHaveLength(2);
  });
});
