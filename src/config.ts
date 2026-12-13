import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface MetisConfig {
  store: {
    maxRuleChars: number;
    maxExcerptChars: number;
    maxActiveRules: number;
    archiveConfidenceThreshold: number;
    defaultConfidence: number;
    unusedDecayDays: number;
    sqliteTimeoutMs: number;
  };
  injector: {
    maxInjectedRules: number;
    maxInjectedChars: number;
    minConfidence: number;
    lockfiles: string[];
  };
  observer: {
    unresolvedFailureThreshold: number;
    penaltyDelta: number;
    helpedDelta: number;
  };
  distiller: {
    lockTtlMs: number;
    batchLimit: number;
    timeoutMs: number;
    provider: string | null;
    model: string | null;
    piBin: string | null;
  };
  classifier: {
    inspectPrefixes: string[];
    verifiers: {
      test: string[];
      typecheck: string[];
      lint: string[];
      build: string[];
    };
  };
}

export const DEFAULT_CONFIG: MetisConfig = {
  store: {
    maxRuleChars: 240,
    maxExcerptChars: 1500,
    maxActiveRules: 200,
    archiveConfidenceThreshold: 0.25,
    defaultConfidence: 0.6,
    unusedDecayDays: 30,
    sqliteTimeoutMs: 5000,
  },
  injector: {
    maxInjectedRules: 4,
    maxInjectedChars: 1200,
    minConfidence: 0.4,
    lockfiles: [
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
      "bun.lockb",
      "bun.lock",
      "Cargo.lock",
      "uv.lock",
      "poetry.lock",
      "go.sum",
    ],
  },
  observer: {
    unresolvedFailureThreshold: 2,
    penaltyDelta: -0.15,
    helpedDelta: 0.05,
  },
  distiller: {
    lockTtlMs: 5 * 60 * 1000,
    batchLimit: 10,
    timeoutMs: 60_000,
    provider: null,
    model: null,
    piBin: null,
  },
  classifier: {
    inspectPrefixes: [
      "ls",
      "cat",
      "head",
      "tail",
      "less",
      "more",
      "rg",
      "grep",
      "ag",
      "fd",
      "find",
      "pwd",
      "echo",
      "printf",
      "which",
      "whereis",
      "type",
      "wc",
      "stat",
      "file",
      "tree",
      "env",
      "printenv",
      "whoami",
      "date",
      "git status",
      "git diff",
      "git log",
      "git show",
      "git branch",
      "git rev-parse",
      "git ls-files",
      "git blame",
    ],
    verifiers: {
      test: [
        "vitest",
        "jest",
        "pytest",
        "mocha",
        "ava",
        "tap",
        "unittest",
        "rspec",
        "phpunit",
        "cargo test",
        "go test",
        "dotnet test",
        "bun test",
        "node --test",
        "npm test",
        "npm run test",
        "pnpm test",
        "pnpm run test",
        "yarn test",
        "yarn run test",
        "bun run test",
      ],
      typecheck: [
        "tsc",
        "pyright",
        "mypy",
        "vue-tsc",
        "svelte-check",
        "typecheck",
        "type-check",
        "check-types",
        "cargo check",
      ],
      lint: [
        "eslint",
        "biome",
        "ruff",
        "flake8",
        "pylint",
        "clippy",
        "rubocop",
        "golangci-lint",
        "oxlint",
        "shellcheck",
        "npm run lint",
        "pnpm run lint",
        "yarn run lint",
        "bun run lint",
      ],
      build: [
        "vite build",
        "webpack",
        "esbuild",
        "rollup",
        "tsup",
        "cargo build",
        "go build",
        "gradle",
        "mvn",
        "npm run build",
        "pnpm run build",
        "yarn run build",
        "bun run build",
      ],
    },
  },
};

function readJsonSafe(filePath: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function mergeSection<T extends object>(base: T, override: unknown): T {
  if (!override || typeof override !== "object" || Array.isArray(override)) {
    return { ...base };
  }
  const result = { ...base };
  for (const [key, val] of Object.entries(override)) {
    if (key in base && val !== undefined) {
      (result as Record<string, unknown>)[key] = val;
    }
  }
  return result;
}

export function mergeMetisConfig(
  base: MetisConfig,
  override: Record<string, unknown>
): MetisConfig {
  return {
    store: mergeSection(base.store, override.store),
    injector: mergeSection(base.injector, override.injector),
    observer: mergeSection(base.observer, override.observer),
    distiller: mergeSection(base.distiller, override.distiller),
    classifier: mergeSection(base.classifier, override.classifier),
  };
}

/**
 * Loads configuration by merging defaults -> ~/.pi/metis/config.json -> <cwd>/.pi/metis.json -> env overrides.
 */
export function loadMetisConfig(cwd: string): MetisConfig {
  const metisHome = process.env.PI_METIS_HOME || path.join(os.homedir(), ".pi", "metis");
  const globalCfg = readJsonSafe(path.join(metisHome, "config.json"));
  const projectCfg = readJsonSafe(path.join(cwd, ".pi", "metis.json"));

  let config = mergeMetisConfig(DEFAULT_CONFIG, globalCfg);
  config = mergeMetisConfig(config, projectCfg);

  if (process.env.PI_METIS_DISTILL_PROVIDER) {
    config.distiller.provider = process.env.PI_METIS_DISTILL_PROVIDER;
  }
  if (process.env.PI_METIS_DISTILL_MODEL) {
    config.distiller.model = process.env.PI_METIS_DISTILL_MODEL;
  }
  if (process.env.PI_METIS_PI_BIN) {
    config.distiller.piBin = process.env.PI_METIS_PI_BIN;
  }

  return config;
}

export function saveGlobalDistillerModel(
  provider: string | null,
  model: string | null
): string {
  const metisHome = process.env.PI_METIS_HOME || path.join(os.homedir(), ".pi", "metis");
  const configPath = path.join(metisHome, "config.json");
  fs.mkdirSync(metisHome, { recursive: true });
  const existing = readJsonSafe(configPath);
  const existingDistiller =
    existing.distiller && typeof existing.distiller === "object" && !Array.isArray(existing.distiller)
      ? (existing.distiller as Record<string, unknown>)
      : {};

  existing.distiller = {
    ...existingDistiller,
    provider,
    model,
  };
  fs.writeFileSync(configPath, JSON.stringify(existing, null, 2) + "\n", "utf-8");
  return configPath;
}
