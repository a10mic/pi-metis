import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanAndRedact } from "./secrets.ts";

export interface SessionAnchor {
  path: string;
  line: number;
  sessionId: string;
  cwd: string;
  role: "user" | "assistant";
  timestamp: string;
  score: number;
  snippet: string;
}

export interface SessionSearchOptions {
  query: string;
  sessionsDir?: string;
  cwd?: string;
  limit?: number;
  maxFiles?: number;
  maxLines?: number;
}

export function defaultSessionsDir(): string {
  return (
    process.env.PI_CODING_AGENT_SESSION_DIR ||
    path.join(os.homedir(), ".pi", "agent", "sessions")
  );
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(b.text);
    }
  }
  return parts.join("\n");
}

function collectJsonlFiles(dir: string): Array<{ filePath: string; mtimeMs: number }> {
  if (!fs.existsSync(dir)) return [];
  const files: Array<{ filePath: string; mtimeMs: number }> = [];

  const walk = (current: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const stat = fs.statSync(full);
          files.push({ filePath: full, mtimeMs: stat.mtimeMs });
        } catch {
          // Skip unreadable files
        }
      }
    }
  };

  walk(dir);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

/**
 * Zero-DB, bounded JSONL session search returning `{ path, line, snippet }` anchors.
 * Scans newest files first, skips thinking/tool_result dumps, and stops at bounds.
 */
export function searchSessionAnchors(options: SessionSearchOptions): SessionAnchor[] {
  const sessionsDir = options.sessionsDir ?? defaultSessionsDir();
  const limit = Math.max(1, Math.min(options.limit ?? 10, 50));
  const maxFiles = options.maxFiles ?? 500;
  const maxLines = options.maxLines ?? 100_000;

  const trimmedQuery = options.query.trim().toLowerCase();
  const terms = trimmedQuery.match(/[a-z0-9_.-]{2,}/g) ?? [];
  if (terms.length === 0) return [];

  const files = collectJsonlFiles(sessionsDir).slice(0, maxFiles);
  const matches: SessionAnchor[] = [];
  let totalLinesScanned = 0;

  for (const { filePath } of files) {
    if (totalLinesScanned >= maxLines || matches.length >= limit * 3) break;

    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf-8");
    } catch {
      continue;
    }

    const lines = raw.split(/\r?\n/);
    if (lines.length === 0) continue;

    let sessionId = path.basename(filePath, ".jsonl");
    let sessionCwd = "";

    for (let i = 0; i < lines.length; i += 1) {
      if (totalLinesScanned >= maxLines) break;
      totalLinesScanned += 1;

      const line = lines[i].trim();
      if (!line) continue;

      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (i === 0 && entry.type === "session") {
        if (typeof entry.id === "string") sessionId = entry.id;
        if (typeof entry.cwd === "string") sessionCwd = entry.cwd;
        if (
          options.cwd &&
          sessionCwd &&
          sessionCwd !== options.cwd &&
          !sessionCwd.startsWith(`${options.cwd}${path.sep}`)
        ) {
          break;
        }
        continue;
      }

      if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") {
        continue;
      }

      const msg = entry.message as Record<string, unknown>;
      const role = msg.role;
      if (role !== "user" && role !== "assistant") continue;

      const text = extractMessageText(msg.content).trim();
      if (!text) continue;

      const lower = text.toLowerCase();
      let termHits = 0;
      for (const term of terms) {
        if (lower.includes(term)) termHits += 1;
      }
      if (termHits === 0) continue;

      const phraseBoost = lower.includes(trimmedQuery) ? 2 : 0;
      const score = termHits / terms.length + phraseBoost;
      const timestamp = typeof entry.timestamp === "string" ? entry.timestamp : "";
      const redacted = scanAndRedact(text).sanitized.replace(/\s+/g, " ").slice(0, 300);

      matches.push({
        path: filePath,
        line: i + 1,
        sessionId,
        cwd: sessionCwd,
        role,
        timestamp,
        score,
        snippet: redacted,
      });
    }
  }

  matches.sort((a, b) => b.score - a.score);
  return matches.slice(0, limit);
}
