import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { classifyCommand } from "../src/classifier.ts";
import { DEFAULT_CONFIG, loadMetisConfig, saveGlobalDistillerModel } from "../src/config.ts";

const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.PI_METIS_HOME;
  delete process.env.PI_METIS_DISTILL_PROVIDER;
  delete process.env.PI_METIS_DISTILL_MODEL;
  delete process.env.PI_METIS_PI_BIN;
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
    process.env.PI_METIS_DISTILL_PROVIDER = "openrouter";
    process.env.PI_METIS_DISTILL_MODEL = "openrouter/free";
    process.env.PI_METIS_PI_BIN = "/usr/local/bin/pi";

    const cfg = loadMetisConfig(repo);
    expect(cfg.store.maxRuleChars).toBe(300);
    expect(cfg.store.maxActiveRules).toBe(DEFAULT_CONFIG.store.maxActiveRules);
    expect(cfg.injector.maxInjectedRules).toBe(3);
    expect(cfg.distiller.provider).toBe("openrouter");
    expect(cfg.distiller.model).toBe("openrouter/free");
    expect(cfg.distiller.piBin).toBe("/usr/local/bin/pi");

    expect(classifyCommand("just verify", cfg).family).toBe("test");
    expect(classifyCommand("bat README.md", cfg).family).toBe("inspect");
  });

  it("persists distiller provider and model to global config.json", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "metis-save-cfg-"));
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "metis-save-proj-"));
    tempDirs.push(home, repo);
    process.env.PI_METIS_HOME = home;

    saveGlobalDistillerModel("openrouter", "openrouter/free");
    const cfg = loadMetisConfig(repo);
    expect(cfg.distiller.provider).toBe("openrouter");
    expect(cfg.distiller.model).toBe("openrouter/free");

    saveGlobalDistillerModel(null, null);
    const resetCfg = loadMetisConfig(repo);
    expect(resetCfg.distiller.provider).toBeNull();
    expect(resetCfg.distiller.model).toBeNull();
  });
});
