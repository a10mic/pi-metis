import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyCommand } from "../src/classifier.ts";
import { DEFAULT_CONFIG, loadMetisConfig } from "../src/config.ts";

const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.PI_METIS_HOME;
  delete process.env.PI_METIS_DISTILL_MODEL;
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("loadMetisConfig", () => {
  it("merges global, project, and env overrides onto defaults", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "metis-home-"));
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "metis-proj-"));
    tempDirs.push(home, repo);

    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ store: { maxRuleChars: 300 }, injector: { maxInjectedRules: 6 } })
    );
    fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".pi", "metis.json"),
      JSON.stringify({
        injector: { maxInjectedRules: 3 },
        classifier: {
          inspectPrefixes: [...DEFAULT_CONFIG.classifier.inspectPrefixes, "bat"],
          verifiers: {
            ...DEFAULT_CONFIG.classifier.verifiers,
            test: [...DEFAULT_CONFIG.classifier.verifiers.test, "just verify"],
          },
        },
      })
    );

    process.env.PI_METIS_HOME = home;
    process.env.PI_METIS_DISTILL_MODEL = "claude-haiku";

    const cfg = loadMetisConfig(repo);
    expect(cfg.store.maxRuleChars).toBe(300);
    expect(cfg.store.maxActiveRules).toBe(DEFAULT_CONFIG.store.maxActiveRules);
    expect(cfg.injector.maxInjectedRules).toBe(3);
    expect(cfg.distiller.model).toBe("claude-haiku");

    expect(classifyCommand("just verify", cfg).family).toBe("test");
    expect(classifyCommand("bat README.md", cfg).family).toBe("inspect");
  });
});
