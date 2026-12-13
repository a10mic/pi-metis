import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadMetisConfig } from "./config.ts";
import {
  acquireLock,
  applyConsolidationOps,
  applyDistillationActions,
  buildConsolidationPrompt,
  buildDistillationPrompt,
  parseConsolidationOutput,
  parseDistillationOutput,
  releaseLock,
} from "./distiller.ts";
import { getHeadSha, hashWatchedFiles } from "./injector.ts";
import { SkillStore } from "./skills.ts";
import { defaultSkillsDir, MetisStore } from "./store.ts";

function parseArgs(argv: string[]): {
  mode: "distill" | "consolidate";
  dbPath: string;
  cwd: string;
  lockPath: string;
  runtimeProvider?: string;
  runtimeModel?: string;
} {
  let mode: "distill" | "consolidate" = "distill";
  let dbPath = "";
  let cwd = process.cwd();
  let lockPath = "";
  let runtimeProvider: string | undefined;
  let runtimeModel: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--mode" && argv[i + 1] === "consolidate") {
      mode = "consolidate";
      i += 1;
    } else if (argv[i] === "--mode" && argv[i + 1]) {
      i += 1;
    } else if (argv[i] === "--db" && argv[i + 1]) dbPath = argv[++i];
    else if (argv[i] === "--cwd" && argv[i + 1]) cwd = argv[++i];
    else if (argv[i] === "--lock" && argv[i + 1]) lockPath = argv[++i];
    else if (argv[i] === "--provider" && argv[i + 1]) runtimeProvider = argv[++i];
    else if (argv[i] === "--model" && argv[i + 1]) runtimeModel = argv[++i];
  }

  if (!dbPath || !lockPath) {
    throw new Error("Missing required --db or --lock arguments");
  }
  return { mode, dbPath, cwd, lockPath, runtimeProvider, runtimeModel };
}

function resolvePiBin(configured: string | null): string {
  if (configured) return configured;
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, "pi");
    if (fs.existsSync(candidate)) return candidate;
  }
  const localBin = path.join(os.homedir(), ".local", "bin", "pi");
  if (fs.existsSync(localBin)) return localBin;
  return "pi";
}

function main(): void {
  const { mode, dbPath, cwd, lockPath, runtimeProvider, runtimeModel } = parseArgs(
    process.argv.slice(2)
  );
  const config = loadMetisConfig(cwd);
  if (!acquireLock(lockPath, Date.now(), config.distiller.lockTtlMs)) {
    return;
  }

  const store = new MetisStore(dbPath, config);
  try {
    const effectiveProvider = config.distiller.provider ?? runtimeProvider;
    const effectiveModel = config.distiller.model ?? runtimeModel;
    const piArgs = ["--no-session"];
    if (effectiveProvider) {
      piArgs.push("--provider", effectiveProvider);
    }
    if (effectiveModel) {
      piArgs.push("--model", effectiveModel);
    }
    const piBin = resolvePiBin(config.distiller.piBin);

    if (mode === "consolidate") {
      const activeRules = store.listActiveRules(0);
      if (activeRules.length < 2) return;
      const prompt = buildConsolidationPrompt(activeRules);
      const stdout = execFileSync(piBin, [...piArgs, "-p", prompt], {
        cwd,
        encoding: "utf-8",
        timeout: config.distiller.timeoutMs,
        env: { ...process.env, PI_METIS_DISABLED: "1" },
        stdio: ["ignore", "pipe", "ignore"],
      });
      const ops = parseConsolidationOutput(stdout);
      applyConsolidationOps(store, ops, getHeadSha(cwd));
      return;
    }

    const skillStore = new SkillStore(defaultSkillsDir(cwd));
    const maxBatches = 5;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      const episodes = store.listPendingEpisodes(config.distiller.batchLimit);
      if (episodes.length === 0) {
        break;
      }

      const existingRules = store.listActiveRules(0);
      const existingSkills = skillStore.listSkills();
      const prompt = buildDistillationPrompt(episodes, existingRules, existingSkills);
      const stdout = execFileSync(piBin, [...piArgs, "-p", prompt], {
        cwd,
        encoding: "utf-8",
        timeout: config.distiller.timeoutMs,
        env: {
          ...process.env,
          PI_METIS_DISABLED: "1",
        },
        stdio: ["ignore", "pipe", "ignore"],
      });

      const actions = parseDistillationOutput(stdout);
      const gitSha = getHeadSha(cwd);
      const fallbackFiles = Array.from(new Set(episodes.flatMap((e) => e.edited_files)));
      applyDistillationActions(
        store,
        actions,
        gitSha,
        fallbackFiles,
        skillStore,
        (files) => hashWatchedFiles(cwd, files)
      );
      store.markEpisodesDistilled(episodes.map((e) => e.id));
    }
  } catch {
    // Fail-soft: leave distilled = 0 so episodes are retried on the next run
  } finally {
    store.close();
    releaseLock(lockPath);
  }
}

main();
