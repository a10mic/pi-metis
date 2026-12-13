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

const REWORK_MAX_PROMPT_CHARS = 250;
const MAX_DIFF_EXCERPT_CHARS = 1000;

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

function sharesCommandToken(failCmd: string, passCmd: string): boolean {
  const tokenize = (s: string) =>
    new Set(
      (s.toLowerCase().match(/[a-z0-9_.-]{3,}/g) ?? []).filter(
        (t) => t !== "run" && t !== "npx" && t !== "exec"
      )
    );
  const a = tokenize(failCmd);
  const b = tokenize(passCmd);
  for (const tok of a) {
    if (b.has(tok)) return true;
  }
  return false;
}

function formatEditDiff(relPath: string, input?: Record<string, unknown>): string {
  if (!input) return "";
  const oldText =
    (typeof input.oldText === "string" && input.oldText) ||
    (typeof input.old_string === "string" && input.old_string) ||
    "";
  const newText =
    (typeof input.newText === "string" && input.newText) ||
    (typeof input.new_string === "string" && input.new_string) ||
    "";
  if (oldText || newText) {
    return `--- ${relPath}\n- ${oldText.trim().slice(0, 220)}\n+ ${newText.trim().slice(0, 220)}`;
  }
  const content = typeof input.content === "string" ? input.content : "";
  if (content) {
    return `--- ${relPath}\n+ ${content.trim().slice(0, 300)}`;
  }
  return "";
}

function buildPrioritizedDiffExcerpt(
  editedDiffs: Map<string, string>,
  failExcerpt: string
): string {
  if (editedDiffs.size === 0) return "";
  const lowerExcerpt = failExcerpt.toLowerCase();
  const entries = Array.from(editedDiffs.entries());
  entries.sort(([fileA], [fileB]) => {
    const baseA = path.basename(fileA).toLowerCase();
    const baseB = path.basename(fileB).toLowerCase();
    const hitA = lowerExcerpt.includes(fileA.toLowerCase()) || lowerExcerpt.includes(baseA) ? 1 : 0;
    const hitB = lowerExcerpt.includes(fileB.toLowerCase()) || lowerExcerpt.includes(baseB) ? 1 : 0;
    return hitB - hitA;
  });
  return entries
    .map(([, hunk]) => hunk)
    .filter(Boolean)
    .join("\n\n")
    .slice(0, MAX_DIFF_EXCERPT_CHARS);
}

export class Observer {
  private state: ObserverState = "IDLE";
  private failing: FailingRecord | null = null;
  private editedFiles = new Set<string>();
  private editedDiffs = new Map<string, string>();
  private activeFiles = new Set<string>();
  private turnFailures = new Map<string, number>();
  private turnPassed = false;
  private turnHadAnyError = false;
  private causalRecordedInTurn = false;
  private savedInTurn = false;
  private reworkDetectedInTurn = false;
  private currentTurnUserPromptLen = 0;
  private currentTurnEditedFiles = new Set<string>();
  private lastTurnEditedFiles = new Set<string>();
  private sessionTurnCount = 0;
  private sessionHadToolActivity = false;
  private sessionHadMemoryWrite = false;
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

  onTurnStart(prompt: string): void {
    this.sessionTurnCount += 1;
    this.currentTurnUserPromptLen = prompt.trim().length;
    this.currentTurnEditedFiles.clear();
    this.reworkDetectedInTurn = false;
  }

  recordInjectedRules(ruleIds: string[]): void {
    for (const id of ruleIds) {
      if (!this.injectedRuleIdsInTurn.includes(id)) {
        this.injectedRuleIdsInTurn.push(id);
      }
    }
  }

  markSavedInTurn(): void {
    this.savedInTurn = true;
    this.sessionHadMemoryWrite = true;
  }

  wasSavedInTurn(): boolean {
    return this.savedInTurn;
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
      this.sessionHadToolActivity = true;
      const rawPath =
        (typeof event.input?.path === "string" && event.input.path) ||
        (typeof event.input?.file_path === "string" && event.input.file_path) ||
        "";
      if (rawPath) {
        const rel = toRelativePath(rawPath, this.repoRoot);
        this.activeFiles.add(rel);
        if ((toolName === "edit" || toolName === "write") && !event.isError) {
          this.currentTurnEditedFiles.add(rel);
          if (
            this.lastTurnEditedFiles.has(rel) &&
            this.currentTurnUserPromptLen > 0 &&
            this.currentTurnUserPromptLen < REWORK_MAX_PROMPT_CHARS
          ) {
            this.reworkDetectedInTurn = true;
          }
          if (this.state === "FAILING" || this.state === "PATCHING") {
            this.state = "PATCHING";
            this.editedFiles.add(rel);
            const hunk = formatEditDiff(rel, event.input);
            if (hunk) this.editedDiffs.set(rel, hunk);
          }
        }
      }
      return;
    }

    if (toolName !== "bash") return;
    this.sessionHadToolActivity = true;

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
      this.editedDiffs.clear();
      return;
    }

    // Command succeeded (exit 0)
    this.turnPassed = true;
    this.turnFailures.delete(sig);

    if (this.state === "PATCHING" && this.failing) {
      const verifiedByCommand =
        sig === this.failing.signature || sharesCommandToken(this.failing.command, command);
      if (!verifiedByCommand) {
        return;
      }

      const diffExcerpt = buildPrioritizedDiffExcerpt(this.editedDiffs, this.failing.excerpt);
      this.store.insertEpisode({
        session_id: this.sessionId,
        kind: "causal",
        fail_cmd: this.failing.command,
        fail_excerpt: this.failing.excerpt,
        edited_files: Array.from(this.editedFiles),
        diff_excerpt: diffExcerpt,
        pass_cmd: command,
      });
      this.causalRecordedInTurn = true;
      this.sessionHadMemoryWrite = true;
      this.turnFailures.delete(this.failing.signature);
      this.state = "IDLE";
      this.failing = null;
      this.editedFiles.clear();
      this.editedDiffs.clear();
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

    if (
      !aborted &&
      !this.causalRecordedInTurn &&
      !this.savedInTurn &&
      Array.isArray(messages) &&
      messages.length > 0 &&
      (this.turnHadAnyError || this.reworkDetectedInTurn)
    ) {
      this.insertReflectionEpisode(
        this.reworkDetectedInTurn ? "rework_detected" : "turn_error",
        messages
      );
    }

    this.lastTurnEditedFiles = new Set(this.currentTurnEditedFiles);
    this.currentTurnEditedFiles.clear();
    this.turnFailures.clear();
    this.turnPassed = false;
    this.turnHadAnyError = false;
    this.causalRecordedInTurn = false;
    this.savedInTurn = false;
    this.reworkDetectedInTurn = false;
    this.injectedRuleIdsInTurn = [];
  }

  captureSessionFlush(messages?: unknown[]): boolean {
    if (
      this.sessionTurnCount < 3 ||
      !this.sessionHadToolActivity ||
      this.sessionHadMemoryWrite ||
      !Array.isArray(messages) ||
      messages.length === 0
    ) {
      return false;
    }
    return this.insertReflectionEpisode("session_flush", messages);
  }

  private insertReflectionEpisode(trigger: string, messages: unknown[]): boolean {
    const recent = messages.slice(-6);
    const lines: string[] = [];

    for (const msg of recent) {
      if (!msg || typeof msg !== "object") continue;
      const role = "role" in msg && typeof msg.role === "string" ? msg.role : "unknown";
      const content = "content" in msg ? extractTextContent(msg.content) : "";
      if (!content.trim()) continue;
      lines.push(`[${role}] ${content.trim().slice(0, 400)}`);
    }

    if (lines.length === 0) return false;

    this.store.insertEpisode({
      session_id: this.sessionId,
      kind: "turn_reflection",
      fail_cmd: trigger,
      fail_excerpt: lines.join("\n"),
      edited_files: Array.from(this.editedFiles),
      pass_cmd: "agent_end",
    });
    this.sessionHadMemoryWrite = true;
    return true;
  }
}
