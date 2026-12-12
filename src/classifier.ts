import { DEFAULT_CONFIG, type MetisConfig } from "./config.ts";

export type VerifierFamily =
  | "test"
  | "typecheck"
  | "lint"
  | "build"
  | "inspect"
  | "unclassified";

export interface ClassifiedCommand {
  family: VerifierFamily;
  signature: string;
}

const FAMILY_PRIORITY: Record<VerifierFamily, number> = {
  test: 5,
  typecheck: 4,
  lint: 3,
  build: 2,
  unclassified: 1,
  inspect: 0,
};

const VERIFIER_FAMILIES: Array<"test" | "typecheck" | "lint" | "build"> = [
  "test",
  "typecheck",
  "lint",
  "build",
];

function stripEnvAssignments(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) {
    i += 1;
  }
  return tokens.slice(i);
}

function matchesPrefix(tokens: string[], prefix: string): boolean {
  const parts = prefix.toLowerCase().trim().split(/\s+/);
  if (parts.length === 0 || tokens.length < parts.length) return false;
  const firstBin = (tokens[0].split("/").pop() ?? tokens[0]).toLowerCase();
  if (firstBin !== parts[0]) return false;
  for (let i = 1; i < parts.length; i += 1) {
    if (tokens[i].toLowerCase() !== parts[i]) return false;
  }
  return true;
}

function matchesKeyword(joinedLower: string, pattern: string): boolean {
  const escaped = pattern.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\b${escaped.replace(/\s+/g, "\\s+")}\\b`).test(joinedLower);
}

function classifySegment(segment: string, config: MetisConfig): ClassifiedCommand {
  const rawTokens = segment.trim().split(/\s+/).filter(Boolean);
  const tokens = stripEnvAssignments(rawTokens);
  if (tokens.length === 0) {
    return { family: "inspect", signature: "" };
  }

  const nonFlag = tokens.filter((t) => !t.startsWith("-"));
  const sigCount =
    nonFlag[0] && ["npm", "pnpm", "yarn", "bun"].includes(nonFlag[0]) && nonFlag[1] === "run"
      ? 3
      : 2;
  const signature = nonFlag.slice(0, sigCount).join(" ") || tokens[0];

  if (config.classifier.inspectPrefixes.some((prefix) => matchesPrefix(tokens, prefix))) {
    return { family: "inspect", signature };
  }

  const joined = tokens.join(" ").toLowerCase();
  for (const family of VERIFIER_FAMILIES) {
    const patterns = config.classifier.verifiers[family] ?? [];
    if (patterns.some((p) => matchesKeyword(joined, p))) {
      return { family, signature };
    }
  }

  return { family: "unclassified", signature };
}

/**
 * Classifies a shell command (including compound `&&`, `||`, `;` chains)
 * by the strongest verifier family present, driven by `config.classifier`.
 */
export function classifyCommand(
  rawCmd: string,
  config: MetisConfig = DEFAULT_CONFIG
): ClassifiedCommand {
  const segments = rawCmd
    .split(/&&|\|\||;/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (segments.length === 0) {
    return { family: "inspect", signature: "" };
  }

  let best = classifySegment(segments[0], config);
  for (let i = 1; i < segments.length; i += 1) {
    const candidate = classifySegment(segments[i], config);
    if (FAMILY_PRIORITY[candidate.family] > FAMILY_PRIORITY[best.family]) {
      best = candidate;
    }
  }
  return best;
}

export function isStrongVerifier(family: VerifierFamily): boolean {
  return family === "test" || family === "typecheck" || family === "lint" || family === "build";
}
