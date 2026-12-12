import { Type } from "@sinclair/typebox";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { loadMetisConfig, type MetisConfig } from "./config.ts";
import { maybeSpawnDistiller } from "./distiller.ts";
import { getHeadSha, recallRules, refreshStaleness, selectRulesForTurn } from "./injector.ts";
import { Observer } from "./observer.ts";
import { defaultDbPath, defaultLockPath, MetisStore, resolveRepoRoot } from "./store.ts";
import type { ExtensionAPI, ExtensionContext } from "./types.ts";

function formatStatus(store: MetisStore, paused: boolean): string {
  const s = store.getStats();
  const stateLabel = paused ? "paused" : `${s.active} active`;
  return `metis · ${stateLabel} · ${s.stale} stale · ${s.pendingEpisodes} pending`;
}

export default function metisExtension(pi: ExtensionAPI): void {
  if (process.env.PI_METIS_DISABLED === "1") {
    return;
  }

  let store: MetisStore | null = null;
  let observer: Observer | null = null;
  let config: MetisConfig | null = null;
  let repoRoot = process.cwd();
  let paused = false;
  let policyInjected = false;
  const injectedInSession = new Set<string>();

  function ensureInitialized(ctx: ExtensionContext): {
    store: MetisStore;
    observer: Observer;
    config: MetisConfig;
  } {
    const cwd = ctx.cwd || process.cwd();
    if (!config) {
      repoRoot = resolveRepoRoot(cwd);
      config = loadMetisConfig(repoRoot);
    }
    if (!store) {
      store = new MetisStore(defaultDbPath(cwd), config);
    }
    if (!observer) {
      observer = new Observer(store, ctx.sessionId || randomUUID(), repoRoot, config);
    }
    return { store, observer, config };
  }

  function updateStatusline(ctx: ExtensionContext): void {
    if (!store) return;
    ctx.ui?.setStatus?.("metis", formatStatus(store, paused));
  }

  pi.on("session_start", (_event, ctx) => {
    try {
      const { store: s, config: cfg } = ensureInitialized(ctx);
      refreshStaleness(s, repoRoot, cfg);
      s.maybeAutoPrune();
      updateStatusline(ctx);
    } catch {
      // Fail-soft
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (paused) return;
    try {
      const { store: s, observer: obs, config: cfg } = ensureInitialized(ctx);
      const prompt = event.prompt ?? "";
      const includePolicy = !policyInjected;
      const { rules, formatted } = selectRulesForTurn(
        s,
        prompt,
        obs.getActiveFiles(),
        injectedInSession,
        cfg,
        includePolicy
      );
      if (includePolicy) policyInjected = true;
      if (!formatted) return;

      if (rules.length > 0) {
        obs.recordInjectedRules(rules.map((r) => r.id));
      }
      return {
        message: {
          customType: "metis-rules",
          content: formatted,
          display: false,
        },
      };
    } catch {
      return;
    }
  });

  pi.on("tool_result", (event, ctx) => {
    if (paused) return;
    try {
      const { observer: obs } = ensureInitialized(ctx);
      obs.onToolResult(event);
    } catch {
      // Fail-soft
    }
  });

  pi.on("agent_end", (event, ctx) => {
    try {
      const { store: s, observer: obs, config: cfg } = ensureInitialized(ctx);
      obs.onAgentEnd(Boolean(event.aborted), event.messages);
      updateStatusline(ctx);
      if (!paused) {
        maybeSpawnDistiller(s, s.dbPath, repoRoot, defaultLockPath(repoRoot), cfg);
      }
    } catch {
      // Fail-soft
    }
  });

  pi.on("session_compact", (_event, ctx) => {
    injectedInSession.clear();
    policyInjected = false;
    updateStatusline(ctx);
  });

  pi.on("session_shutdown", () => {
    try {
      if (store) {
        if (!paused) {
          maybeSpawnDistiller(store, store.dbPath, repoRoot, defaultLockPath(repoRoot), config ?? undefined);
        }
        store.close();
        store = null;
        observer = null;
      }
    } catch {
      // Fail-soft
    }
  });

  pi.registerTool<{
    content: string;
    scope_glob?: string;
    watched_files?: string[];
    pinned?: boolean;
    replace_id?: string;
  }>({
    name: "metis_remember",
    label: "Remember Rule",
    description:
      "Save or refine a concise, reusable codebase rule, convention, or user preference into Metis memory (automatically secret-scanned and git-anchored).",
    parameters: Type.Object({
      content: Type.String({ description: "Concise actionable rule (max 240 chars)" }),
      scope_glob: Type.Optional(
        Type.String({ description: "Path glob like 'src/**' or '*' (default '*')" })
      ),
      watched_files: Type.Optional(
        Type.Array(Type.String(), { description: "Relative file paths tied to this rule" })
      ),
      pinned: Type.Optional(
        Type.Boolean({ description: "True for standing user preferences/rules that should always be prioritized" })
      ),
      replace_id: Type.Optional(
        Type.String({ description: "Optional existing rule ID (or 8-char prefix) to update in place while preserving confidence history" })
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { store: s } = ensureInitialized(ctx);
      const headSha = getHeadSha(repoRoot);
      if (params.replace_id) {
        const updated = s.updateRule(params.replace_id, {
          content: params.content,
          scope_glob: params.scope_glob,
          watched_files: params.watched_files,
          pinned: params.pinned,
          git_sha: headSha,
        });
        if (!updated) {
          return {
            content: [{ type: "text", text: `Rule not found to replace: ${params.replace_id}` }],
          };
        }
        updateStatusline(ctx);
        return {
          content: [
            {
              type: "text",
              text: `Updated rule [${updated.id.slice(0, 8)}] (${updated.scope_glob}${updated.pinned ? ", pinned" : ""}): ${updated.content}`,
            },
          ],
        };
      }
      const rule = s.insertRule({
        content: params.content,
        scope_glob: params.scope_glob ?? "*",
        git_sha: headSha,
        watched_files: params.watched_files ?? [],
        pinned: Boolean(params.pinned),
        confidence: params.pinned ? 0.85 : undefined,
      });
      updateStatusline(ctx);
      return {
        content: [
          {
            type: "text",
            text: `Saved rule [${rule.id.slice(0, 8)}] (${rule.scope_glob}${rule.pinned ? ", pinned" : ""}): ${rule.content}`,
          },
        ],
      };
    },
  });

  pi.registerTool<{
    query?: string;
    scope?: string;
    include_stale?: boolean;
  }>({
    name: "metis_recall",
    label: "Recall Rules",
    description:
      "Search learned rules and conventions in Metis memory by keyword or file scope.",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Keywords to search via FTS5" })),
      scope: Type.Optional(Type.String({ description: "Relative file path to match scope globs against" })),
      include_stale: Type.Optional(Type.Boolean({ description: "Include stale rules needing verification" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { store: s } = ensureInitialized(ctx);
      const hits = recallRules(s, params.query, params.scope, Boolean(params.include_stale));
      if (hits.length === 0) {
        return { content: [{ type: "text", text: "No matching rules found in Metis memory." }] };
      }
      const text = hits
        .map(
          (r) =>
            `- [${r.id.slice(0, 8)}] (${r.status}, ${r.scope_glob}, conf=${r.confidence.toFixed(2)}${r.pinned ? ", pinned" : ""}): ${r.content}`
        )
        .join("\n");
      return { content: [{ type: "text", text }] };
    },
  });

  pi.registerTool<{ id: string }>({
    name: "metis_forget",
    label: "Forget Rule",
    description: "Archive an outdated or incorrect rule from Metis memory.",
    parameters: Type.Object({
      id: Type.String({ description: "Rule ID (full UUID or 8-char prefix)" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { store: s } = ensureInitialized(ctx);
      const match = s.listAllRules().find((r) => r.id === params.id || r.id.startsWith(params.id));
      if (!match) {
        return { content: [{ type: "text", text: `Rule not found: ${params.id}` }] };
      }
      s.reanchorRule(match.id, getHeadSha(repoRoot), false);
      updateStatusline(ctx);
      return {
        content: [{ type: "text", text: `Archived rule [${match.id.slice(0, 8)}].` }],
      };
    },
  });

  pi.registerTool<{ id: string; still_valid: boolean }>({
    name: "metis_verify_rule",
    label: "Verify Metis Rule",
    description:
      "Re-anchor a stale learned rule to the current git HEAD if still valid, or archive it if outdated.",
    parameters: Type.Object({
      id: Type.String({ description: "Rule ID (full UUID or 8-char prefix)" }),
      still_valid: Type.Boolean({ description: "True if the rule still holds, false to archive" }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { store: s } = ensureInitialized(ctx);
      const all = s.listAllRules();
      const match = all.find((r) => r.id === params.id || r.id.startsWith(params.id));
      if (!match) {
        return {
          content: [{ type: "text", text: `Rule not found: ${params.id}` }],
        };
      }
      const headSha = getHeadSha(repoRoot);
      const updated = s.reanchorRule(match.id, headSha, params.still_valid);
      updateStatusline(ctx);
      return {
        content: [
          {
            type: "text",
            text: `Rule ${match.id.slice(0, 8)} marked ${updated?.status ?? "updated"} (git_sha=${headSha.slice(0, 7)}).`,
          },
        ],
      };
    },
  });

  pi.registerCommand("metis", {
    description: "Inspect and manage pi-metis memory (status | pause | resume | prune | distill | export)",
    handler: (args, ctx) => {
      const sub = (args || "status").trim().toLowerCase();
      const { store: s, config: cfg } = ensureInitialized(ctx);

      if (sub === "pause") {
        paused = true;
        updateStatusline(ctx);
        ctx.ui?.notify?.("pi-metis paused for this session.", "info");
        return;
      }

      if (sub === "resume") {
        paused = false;
        updateStatusline(ctx);
        ctx.ui?.notify?.("pi-metis resumed.", "info");
        return;
      }

      if (sub === "prune") {
        const res = s.pruneRules(cfg.store.unusedDecayDays);
        updateStatusline(ctx);
        ctx.ui?.notify?.(
          `Pruned: ${res.archivedStale} stale archived, ${res.decayed} unused rules decayed.`,
          "info"
        );
        return;
      }

      if (sub === "distill") {
        const spawned = maybeSpawnDistiller(
          s,
          s.dbPath,
          repoRoot,
          defaultLockPath(repoRoot),
          cfg
        );
        ctx.ui?.notify?.(
          spawned ? "Background distillation started." : "No pending episodes or distiller already running.",
          "info"
        );
        return;
      }

      if (sub === "export") {
        const outPath = s.dbPath.replace(/\.sqlite$/, ".MEMORY.md");
        fs.writeFileSync(outPath, s.exportMarkdown(), "utf-8");
        ctx.ui?.notify?.(`Exported Metis memory snapshot to ${outPath}`, "info");
        return;
      }

      const stats = s.getStats();
      const top = s.listActiveRules(0).slice(0, 5);
      const lines = [
        `pi-metis (${paused ? "paused" : "active"}) — ${stats.active} active, ${stats.stale} stale, ${stats.archived} archived, ${stats.pendingEpisodes} pending episodes`,
        ...top.map(
          (r) =>
            `  • [${r.id.slice(0, 8)}] (${r.scope_glob}, conf=${r.confidence.toFixed(2)}) ${r.content}`
        ),
      ];
      ctx.ui?.notify?.(lines.join("\n"), "info");
    },
  });
}
