import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireLock,
  applyDistillationActions,
  parseDistillationOutput,
  releaseLock,
} from "../src/distiller.ts";
import metisExtension from "../src/index.ts";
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
});
