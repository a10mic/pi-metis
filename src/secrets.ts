const INJECTION_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  {
    regex: /<\/?(?:learned_rules|stale_rules_to_verify|metis_policy|metis_skills|system|instructions)\b[^>]*>/gi,
    replacement: "[REDACTED_TAG]",
  },
  {
    regex: /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?\b/gi,
    replacement: "[REDACTED_INJECTION]",
  },
  {
    regex: /\b(?:override|reveal|print)\s+(?:the\s+)?system\s+prompt\b/gi,
    replacement: "[REDACTED_INJECTION]",
  },
];

const SECRET_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  {
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  {
    regex: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
    replacement: "Bearer [REDACTED_TOKEN]",
  },
  {
    regex: /\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z\-_]{35})\b/g,
    replacement: "[REDACTED_KEY]",
  },
  {
    regex: /\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL)[A-Z0-9_]*)\s*=\s*(["']?)([^\s"']{8,})\2/gi,
    replacement: "$1=[REDACTED]",
  },
];

export function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isLikelySecretToken(token: string): boolean {
  if (token.length < 24) return false;
  // Skip obvious file paths or URLs without query tokens
  if (token.includes("/") && !token.includes("=") && /^[A-Za-z0-9_./-]+$/.test(token)) {
    return false;
  }
  const hasLetter = /[A-Za-z]/.test(token);
  const digitCount = (token.match(/[0-9]/g) ?? []).length;
  if (!hasLetter || digitCount < 3) return false;
  return shannonEntropy(token) >= 4.5;
}

export interface RedactionResult {
  sanitized: string;
  redactions: number;
}

/**
 * Redacts known secret patterns, high-entropy tokens, and prompt-injection
 * directives/tag breakouts before persistence.
 */
export function scanAndRedact(text: string): RedactionResult {
  let sanitized = text;
  let redactions = 0;

  for (const { regex, replacement } of INJECTION_PATTERNS) {
    sanitized = sanitized.replace(regex, () => {
      redactions += 1;
      return replacement;
    });
  }

  for (const { regex, replacement } of SECRET_PATTERNS) {
    sanitized = sanitized.replace(regex, (...args) => {
      redactions += 1;
      // Preserve capture group $1 for env-var style replacements
      if (replacement.includes("$1") && typeof args[1] === "string") {
        return replacement.replace("$1", args[1]);
      }
      return replacement;
    });
  }

  sanitized = sanitized.replace(/[A-Za-z0-9+/=_-]{24,}/g, (token) => {
    if (token.startsWith("REDACTED")) return token;
    if (isLikelySecretToken(token)) {
      redactions += 1;
      return "[REDACTED_SECRET]";
    }
    return token;
  });

  return { sanitized, redactions };
}
