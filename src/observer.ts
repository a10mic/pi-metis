import path from "node:path";
import { DEFAULT_CONFIG, type MetisConfig } from "./config.ts";
import type { MetisStore } from "./store.ts";
import type { ToolResultEvent } from "./types.ts";

type ObserverState = "IDLE" | "FAILING" | "PATCHING";

interface FailingRecord {
  command: string;
  signature: string;
  excerpt: string;
}

function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
        return part.text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function toRelativePath(filePath: string, repoRoot: string): string {
  if (!path.isAbsolute(filePath)) return filePath;
  const rel = path.relative(repoRoot, filePath);
  return rel.startsWith("..") ? filePath : rel;
}

function commandSignature(rawCmd: string): string {
  const tokens = rawCmd
    .trim()
    .split(/\s+/)
    .filter((t) => t && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) && !t.startsWith("-"));
  return tokens.slice(0, 2).join(" ") || rawCmd.trim();
}

export class Observer {
  private state: ObserverState = "IDLE";
  private failing: FailingRecord | null = null;
  private editedFiles = new Set<string>();
  private activeFiles = new Set<string>();
  private turnFailures = new Map<string, number>();
  private turnPassed = false;
  private turnHadAnyError = false;
  private causalRecordedInTurn = false;
  private injectedRuleIdsInTurn: string[] = [];

  private readonly store: MetisStore;
  private readonly sessionId: string;
  private readonly repoRoot: string;
  private readonly config: MetisConfig;

  constructor(
    store: MetisStore,
    sessionId: string,
    repoRoot: string,
    config: MetisConfig = DEFAULT_CONFIG
  ) {
    this.store = store;
    this.sessionId = sessionId;
    this.repoRoot = repoRoot;
    this.config = config;
  }

  recordInjectedRules(ruleIds: string[]): void {
    for (const id of ruleIds) {
      if (!this.injectedRuleIdsInTurn.includes(id)) {
        this.injectedRuleIdsInTurn.push(id);
      }
    }
  }

  getActiveFiles(): string[] {
    return Array.from(this.activeFiles);
  }

  getState(): ObserverState {
    return this.state;
  }

  onToolResult(event: ToolResultEvent): void {
    const toolName = event.toolName.toLowerCase();

    if (toolName === "read" || toolName === "edit" || toolName === "write") {
      const rawPath =
        (typeof event.input?.path === "string" && event.input.path) ||
        (typeof event.input?.file_path === "string" && event.input.file_path) ||
        "";
      if (rawPath) {
        const rel = toRelativePath(rawPath, this.repoRoot);
        this.activeFiles.add(rel);
        if ((toolName === "edit" || toolName === "write") && !event.isError) {
          if (this.state === "FAILING" || this.state === "PATCHING") {
            this.state = "PATCHING";
            this.editedFiles.add(rel);
          }
        }
      }
      return;
    }

    if (toolName !== "bash") return;

    const command =
      (typeof event.input?.command === "string" && event.input.command) ||
      (typeof event.input?.cmd === "string" && event.input.cmd) ||
      "";
    if (!command.trim()) return;

    const sig = commandSignature(command);
    const aborted =
      event.details?.aborted === true ||
      event.details?.cancelled === true ||
      event.details?.signal === "SIGINT";

    if (event.isError) {
      if (aborted) return;
      this.turnHadAnyError = true;
      const excerpt = extractTextContent(event.content).slice(-this.config.store.maxExcerptChars);
      this.turnFailures.set(sig, (this.turnFailures.get(sig) ?? 0) + 1);
      this.state = "FAILING";
      this.failing = { command, signature: sig, excerpt };
      this.editedFiles.clear();
      return;
    }

    // Command succeeded (exit 0) — let the distiller LLM judge root cause & reusability
    this.turnPassed = true;
    this.turnFailures.delete(sig);

    if (this.state === "PATCHING" && this.failing) {
      this.store.insertEpisode({
        session_id: this.sessionId,
        kind: "causal",
        fail_cmd: this.failing.command,
        fail_excerpt: this.failing.excerpt,
        edited_files: Array.from(this.editedFiles),
        pass_cmd: command,
      });
      this.causalRecordedInTurn = true;
      this.turnFailures.delete(this.failing.signature);
      this.state = "IDLE";
      this.failing = null;
      this.editedFiles.clear();
    }
  }

  onAgentEnd(aborted = false, messages?: unknown[]): void {
    if (!aborted && this.injectedRuleIdsInTurn.length > 0) {
      let hasRepeatedUnresolvedFailure = false;
      for (const count of this.turnFailures.values()) {
        if (count >= this.config.observer.unresolvedFailureThreshold) {
          hasRepeatedUnresolvedFailure = true;
          break;
        }
      }

      if (hasRepeatedUnresolvedFailure) {
        for (const id of this.injectedRuleIdsInTurn) {
          this.store.adjustConfidence(id, this.config.observer.penaltyDelta, 0, 1);
        }
      } else if (this.turnPassed) {
        for (const id of this.injectedRuleIdsInTurn) {
          this.store.adjustConfidence(id, this.config.observer.helpedDelta, 1, 0);
        }
      }
    }

    if (!aborted && !this.causalRecordedInTurn && Array.isArray(messages) && messages.length > 0) {
      this.maybeCaptureTurnReflection(messages);
    }

    this.turnFailures.clear();
    this.turnPassed = false;
    this.turnHadAnyError = false;
    this.causalRecordedInTurn = false;
    this.injectedRuleIdsInTurn = [];
  }

  private maybeCaptureTurnReflection(messages: unknown[]): void {
    const recent = messages.slice(-6);
    const lines: string[] = [];
    let hasUserCorrectionOrDirective = false;

    for (const msg of recent) {
      if (!msg || typeof msg !== "object") continue;
      const role = "role" in msg && typeof msg.role === "string" ? msg.role : "unknown";
      const content = "content" in msg ? extractTextContent(msg.content) : "";
      if (!content.trim()) continue;
      if (
        role === "user" &&
        /\b(no,|wrong|don'?t|never|always|instead|prefer|remember|stop doing)\b/i.test(content)
      ) {
        hasUserCorrectionOrDirective = true;
      }
      lines.push(`[${role}] ${content.trim().slice(0, 400)}`);
    }

    if (lines.length === 0) return;
    if (!this.turnHadAnyError && !hasUserCorrectionOrDirective) return;

    this.store.insertEpisode({
      session_id: this.sessionId,
      kind: "turn_reflection",
      fail_cmd: hasUserCorrectionOrDirective ? "user_correction" : "turn_error",
      fail_excerpt: lines.join("\n"),
      edited_files: Array.from(this.editedFiles),
      pass_cmd: "agent_end",
    });
  }
}
