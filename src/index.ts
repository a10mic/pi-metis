import { Type } from "@sinclair/typebox";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { loadMetisConfig, saveGlobalDistillerModel, type MetisConfig } from "./config.ts";
import { maybeSpawnConsolidator, maybeSpawnDistiller } from "./distiller.ts";
import {
  getHeadSha,
  hashWatchedFiles,
  recallRules,
  refreshStaleness,
  selectRulesForTurn,
} from "./injector.ts";
import { Observer } from "./observer.ts";
import { searchSessionAnchors } from "./session-search.ts";
import { SkillStore } from "./skills.ts";
import {
  defaultDbPath,
  defaultGlobalDbPath,
  defaultGlobalSkillsDir,
  defaultLockPath,
  defaultSkillsDir,
  MetisStore,
  resolveRepoRoot,
} from "./store.ts";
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
  let globalStore: MetisStore | null = null;
  let skillStore: SkillStore | null = null;
  let globalSkillStore: SkillStore | null = null;
  let observer: Observer | null = null;
  let config: MetisConfig | null = null;
  let repoRoot = process.cwd();
  let paused = process.env.PI_METIS_READONLY === "1";
  let policyInjected = false;
  let lastModel: { provider?: string; id?: string } | undefined;
  let lastMessages: unknown[] | undefined;
  const injectedInSession = new Set<string>();

  function ensureInitialized(ctx: ExtensionContext): {
    store: MetisStore;
    globalStore: MetisStore;
    skillStore: SkillStore;
    globalSkillStore: SkillStore;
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
    if (!globalStore) {
      globalStore = new MetisStore(defaultGlobalDbPath(), config);
    }
    if (!skillStore) {
      skillStore = new SkillStore(defaultSkillsDir(cwd));
    }
    if (!globalSkillStore) {
      globalSkillStore = new SkillStore(defaultGlobalSkillsDir());
    }
    if (!observer) {
      observer = new Observer(store, ctx.sessionId || randomUUID(), repoRoot, config);
    }
    if (ctx.model) {
      lastModel = ctx.model;
    }
    return { store, globalStore, skillStore, globalSkillStore, observer, config };
  }

  function updateStatusline(ctx: ExtensionContext): void {
    if (!store) return;
    ctx.ui?.setStatus?.("metis", formatStatus(store, paused));
  }

  pi.on("session_start", (_event, ctx) => {
    try {
      const { store: s, globalStore: gs, skillStore: sk, config: cfg } = ensureInitialized(ctx);
      refreshStaleness(s, repoRoot, cfg, sk);
      s.maybeAutoPrune();
      gs.maybeAutoPrune();
      updateStatusline(ctx);
    } catch {
      // Fail-soft
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (paused) return;
    try {
      const {
        store: s,
        globalStore: gs,
        skillStore: sk,
        globalSkillStore: gsk,
        observer: obs,
        config: cfg,
      } = ensureInitialized(ctx);
      const prompt = event.prompt ?? "";
      obs.onTurnStart(prompt);
      const includePolicy = !policyInjected;
      const { rules, formatted } = selectRulesForTurn(
        s,
        prompt,
        obs.getActiveFiles(),
        injectedInSession,
        cfg,
        includePolicy,
        gs
      );

      let fullContent = formatted ?? "";
      if (includePolicy) {
        policyInjected = true;
        const combinedSkills = [
          ...sk.listSkills().map((item) => ({ item, isGlobal: false })),
          ...gsk.listSkills().map((item) => ({ item, isGlobal: true })),
        ].slice(0, 8);
        if (combinedSkills.length > 0) {
          const skillList = combinedSkills
            .map(
              ({ item, isGlobal }) =>
                `- ${item.name}${isGlobal ? " [global]" : ""}${item.status === "stale" ? " [stale: run verify]" : ""}: ${item.description}`
            )
            .join("\n");
          const skillBlock = `<metis_skills>\nUse metis_skill_manage(action="read", name="...") to load a procedure:\n${skillList}\n</metis_skills>`;
          fullContent = fullContent ? `${fullContent}\n\n${skillBlock}` : skillBlock;
        }
      }
      if (!fullContent) return;

      if (rules.length > 0) {
        obs.recordInjectedRules(rules.map((r) => r.id));
      }
      return {
        message: {
          customType: "metis-rules",
          content: fullContent,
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
      const alreadySaved = obs.wasSavedInTurn();
      if (Array.isArray(event.messages)) {
        lastMessages = event.messages;
      }
      obs.onAgentEnd(Boolean(event.aborted), event.messages);
      updateStatusline(ctx);
      if (!paused && cfg.distiller.mode === "auto" && !alreadySaved) {
        maybeSpawnDistiller(
          s,
          s.dbPath,
          repoRoot,
          defaultLockPath(repoRoot),
          cfg,
          ctx.model ?? lastModel
        );
      }
    } catch {
      // Fail-soft
    }
  });

  pi.on("session_compact", (_event, ctx) => {
    try {
      observer?.captureSessionFlush(lastMessages);
    } catch {
      // Fail-soft
    }
    injectedInSession.clear();
    policyInjected = false;
    updateStatusline(ctx);
  });

  pi.on("session_shutdown", () => {
    try {
      if (store) {
        observer?.captureSessionFlush(lastMessages);
        if (!paused && config?.distiller.mode !== "on-demand") {
          maybeSpawnDistiller(
            store,
            store.dbPath,
            repoRoot,
            defaultLockPath(repoRoot),
            config ?? undefined,
            lastModel
          );
        }
        store.close();
        store = null;
        observer = null;
      }
      if (globalStore) {
        globalStore.close();
        globalStore = null;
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
    tier?: "project" | "global";
    replace_id?: string;
    reason?: string;
  }>({
    name: "metis_remember",
    label: "Remember Rule",
    description:
      "Save or refine a concise, reusable codebase rule, convention, or cross-project user preference into Metis memory (automatically secret-scanned and git-anchored).",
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
      tier: Type.Optional(
        Type.Union([Type.Literal("project"), Type.Literal("global")], {
          description: "Store in 'project' (default) or 'global' (cross-project user preferences)",
        })
      ),
      replace_id: Type.Optional(
        Type.String({ description: "Optional existing rule ID (or 8-char prefix) to update in place while preserving confidence history" })
      ),
      reason: Type.Optional(
        Type.String({ description: "Optional reason for superseding when replace_id is provided" })
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { store: s, globalStore: gs, observer: obs } = ensureInitialized(ctx);
      obs.markSavedInTurn();
      const isGlobal = params.tier === "global";
      const target = isGlobal ? gs : s;
      const headSha = isGlobal ? "none" : getHeadSha(repoRoot);
      if (params.replace_id) {
        const updated =
          s.updateRule(params.replace_id, {
            content: params.content,
            scope_glob: params.scope_glob,
            watched_files: params.watched_files,
            pinned: params.pinned,
            git_sha: getHeadSha(repoRoot),
            reason: params.reason,
          }) ??
          gs.updateRule(params.replace_id, {
            content: params.content,
            scope_glob: params.scope_glob,
            watched_files: params.watched_files,
            pinned: params.pinned,
            git_sha: "none",
            reason: params.reason,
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
      const watched = isGlobal ? [] : (params.watched_files ?? []);
      const rule = target.insertRule({
        content: params.content,
        scope_glob: params.scope_glob ?? "*",
        git_sha: headSha,
        watched_files: watched,
        file_hashes: isGlobal ? {} : hashWatchedFiles(repoRoot, watched),
        pinned: Boolean(params.pinned),
        confidence: params.pinned ? 0.85 : undefined,
      });
      updateStatusline(ctx);
      return {
        content: [
          {
            type: "text",
            text: `Saved rule [${rule.id.slice(0, 8)}] (${isGlobal ? "global, " : ""}${rule.scope_glob}${rule.pinned ? ", pinned" : ""}): ${rule.content}`,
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
      "Search learned rules and conventions in Metis memory (project + global) by keyword or file scope.",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: "Keywords to search via FTS5" })),
      scope: Type.Optional(Type.String({ description: "Relative file path to match scope globs against" })),
      include_stale: Type.Optional(Type.Boolean({ description: "Include stale rules needing verification" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { store: s, globalStore: gs, observer: obs } = ensureInitialized(ctx);
      obs.markSavedInTurn();
      const hits = recallRules(
        s,
        params.query,
        params.scope,
        Boolean(params.include_stale),
        10,
        gs
      );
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

  pi.registerTool({
    name: "metis_distill",
    label: "Distill Pending Episodes",
    description:
      "Trigger background distillation of pending fail->edit->pass or error episodes into reusable rules/skills when needed.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const { store: s, config: cfg } = ensureInitialized(ctx);
      const pending = s.listPendingEpisodes(1);
      if (pending.length === 0) {
        return { content: [{ type: "text", text: "No pending episodes to distill." }] };
      }
      const spawned = maybeSpawnDistiller(
        s,
        s.dbPath,
        repoRoot,
        defaultLockPath(repoRoot),
        cfg,
        ctx.model ?? lastModel
      );
      return {
        content: [
          {
            type: "text",
            text: spawned
              ? "Started background distillation for pending episodes."
              : "Distillation worker is already running.",
          },
        ],
      };
    },
  });

  pi.registerTool<{ id: string; reason?: string }>({
    name: "metis_forget",
    label: "Forget Rule",
    description: "Archive an outdated or incorrect rule from Metis memory (project or global).",
    parameters: Type.Object({
      id: Type.String({ description: "Rule ID (full UUID or 8-char prefix)" }),
      reason: Type.Optional(Type.String({ description: "Optional reason for archiving" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { store: s, globalStore: gs, observer: obs } = ensureInitialized(ctx);
      obs.markSavedInTurn();
      const projectMatch = s
        .listAllRules()
        .find((r) => r.id === params.id || r.id.startsWith(params.id));
      if (projectMatch) {
        s.reanchorRule(projectMatch.id, getHeadSha(repoRoot), false, Date.now(), params.reason);
        updateStatusline(ctx);
        return {
          content: [{ type: "text", text: `Archived rule [${projectMatch.id.slice(0, 8)}].` }],
        };
      }
      const globalMatch = gs
        .listAllRules()
        .find((r) => r.id === params.id || r.id.startsWith(params.id));
      if (globalMatch) {
        gs.reanchorRule(globalMatch.id, "none", false, Date.now(), params.reason);
        return {
          content: [{ type: "text", text: `Archived global rule [${globalMatch.id.slice(0, 8)}].` }],
        };
      }
      return { content: [{ type: "text", text: `Rule not found: ${params.id}` }] };
    },
  });

  pi.registerTool<{
    action: "create" | "patch" | "read" | "list" | "verify" | "delete";
    name?: string;
    description?: string;
    content?: string;
    verify_cmd?: string;
    watched_files?: string[];
    tier?: "project" | "global";
    old_text?: string;
    new_text?: string;
  }>({
    name: "metis_skill_manage",
    label: "Manage Metis Skills",
    description:
      "Create, patch, read, list, verify (with verify_cmd), or delete reusable procedural SKILL.md workflows stored under ~/.pi/metis/skills/ (project or global).",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("create"),
        Type.Literal("patch"),
        Type.Literal("read"),
        Type.Literal("list"),
        Type.Literal("verify"),
        Type.Literal("delete"),
      ]),
      name: Type.Optional(Type.String({ description: "Skill name/slug (required except for 'list')" })),
      description: Type.Optional(Type.String({ description: "Short description (for 'create')" })),
      content: Type.Optional(Type.String({ description: "Markdown procedure steps/pitfalls (for 'create')" })),
      verify_cmd: Type.Optional(Type.String({ description: "Optional shell command to verify the skill" })),
      watched_files: Type.Optional(
        Type.Array(Type.String(), { description: "Relative file paths tied to this skill (for 'create')" })
      ),
      tier: Type.Optional(
        Type.Union([Type.Literal("project"), Type.Literal("global")], {
          description: "Store in 'project' (default) or 'global' (cross-project workflows)",
        })
      ),
      old_text: Type.Optional(Type.String({ description: "Target text to replace (for 'patch')" })),
      new_text: Type.Optional(Type.String({ description: "Replacement or appended text (for 'patch')" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { skillStore: sk, globalSkillStore: gsk, observer: obs } = ensureInitialized(ctx);

      if (params.action === "list") {
        const projectList = sk.listSkills().map((item) => ({ item, isGlobal: false }));
        const globalList = gsk.listSkills().map((item) => ({ item, isGlobal: true }));
        const list = [...projectList, ...globalList];
        if (list.length === 0) {
          return { content: [{ type: "text", text: "No Metis skills stored yet." }] };
        }
        const text = list
          .map(
            ({ item, isGlobal }) =>
              `- ${item.name} (${isGlobal ? "global, " : ""}conf=${item.confidence.toFixed(2)}${item.verify_cmd ? `, verify="${item.verify_cmd}"` : ""}): ${item.description}`
          )
          .join("\n");
        return { content: [{ type: "text", text }] };
      }

      if (!params.name) {
        return { content: [{ type: "text", text: "Skill 'name' is required for this action." }] };
      }

      const targetStore =
        params.tier === "global"
          ? gsk
          : params.tier === "project"
            ? sk
            : sk.getSkill(params.name)
              ? sk
              : gsk.getSkill(params.name)
                ? gsk
                : sk;

      if (params.action === "read") {
        const skill = targetStore.getSkill(params.name);
        if (!skill) {
          return { content: [{ type: "text", text: `Skill not found: ${params.name}` }] };
        }
        return {
          content: [
            {
              type: "text",
              text: `# ${skill.name} (conf=${skill.confidence.toFixed(2)})\n${skill.description}\n\n${skill.body}`,
            },
          ],
        };
      }

      if (params.action === "create") {
        obs.markSavedInTurn();
        const isGlobal = params.tier === "global";
        const watched = isGlobal ? [] : (params.watched_files ?? []);
        const created = (isGlobal ? gsk : sk).createSkill({
          name: params.name,
          description: params.description ?? "",
          content: params.content ?? "",
          verify_cmd: params.verify_cmd ?? null,
          watched_files: watched,
          file_hashes: isGlobal ? {} : hashWatchedFiles(repoRoot, watched),
          git_sha: isGlobal ? "none" : getHeadSha(repoRoot),
        });
        return {
          content: [
            {
              type: "text",
              text: `Created ${isGlobal ? "global " : ""}skill '${created.name}' at ${created.filePath}`,
            },
          ],
        };
      }

      if (params.action === "patch") {
        obs.markSavedInTurn();
        const isGlobal = targetStore === gsk;
        const patched = targetStore.patchSkill(
          params.name,
          params.old_text ?? "",
          params.new_text ?? "",
          isGlobal ? "none" : getHeadSha(repoRoot)
        );
        if (!patched) {
          return { content: [{ type: "text", text: `Skill not found: ${params.name}` }] };
        }
        return { content: [{ type: "text", text: `Patched skill '${patched.name}'.` }] };
      }

      if (params.action === "verify") {
        const isGlobal = targetStore === gsk;
        const existingSkill = targetStore.getSkill(params.name);
        const hashes =
          existingSkill && !isGlobal
            ? hashWatchedFiles(repoRoot, existingSkill.watched_files)
            : undefined;
        const res = targetStore.verifySkill(
          params.name,
          repoRoot,
          isGlobal ? "none" : getHeadSha(repoRoot),
          hashes
        );
        if (!res.skill) {
          return { content: [{ type: "text", text: res.output }] };
        }
        return {
          content: [
            {
              type: "text",
              text: `Skill '${res.skill.name}' verification ${res.passed ? "PASSED" : "FAILED"} (conf=${res.skill.confidence.toFixed(2)}).\n${res.output}`,
            },
          ],
        };
      }

      const deleted = targetStore.deleteSkill(params.name);
      return {
        content: [
          {
            type: "text",
            text: deleted ? `Deleted skill '${params.name}'.` : `Skill not found: ${params.name}`,
          },
        ],
      };
    },
  });

  pi.registerTool<{
    query: string;
    current_project_only?: boolean;
    limit?: number;
  }>({
    name: "metis_session_search",
    label: "Search Past Sessions",
    description:
      "Search past Pi session JSONL transcripts on demand (zero-DB anchor search) for decisions or details not stored as rules.",
    parameters: Type.Object({
      query: Type.String({ description: "Keywords or phrase to search in past sessions" }),
      current_project_only: Type.Optional(
        Type.Boolean({ description: "Limit to sessions for the current repo (default true)" })
      ),
      limit: Type.Optional(
        Type.Number({ description: "Max matching anchors to return (default 10)" })
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const anchors = searchSessionAnchors({
        query: params.query,
        cwd: params.current_project_only === false ? undefined : repoRoot,
        limit: params.limit ?? 10,
      });
      if (anchors.length === 0) {
        return { content: [{ type: "text", text: "No matching past session entries found." }] };
      }
      const text = anchors
        .map(
          (a) =>
            `- [${a.sessionId.slice(0, 8)}] (${a.role}, ${a.path}:${a.line}): ${a.snippet}`
        )
        .join("\n");
      return { content: [{ type: "text", text }] };
    },
  });

  pi.registerTool({
    name: "metis_distill",
    label: "Distill Pending Episodes",
    description:
      "Trigger background distillation of pending fail->edit->pass or error episodes into reusable rules/skills when needed.",
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const { store: s, config: cfg } = ensureInitialized(ctx);
      const pending = s.listPendingEpisodes(1);
      if (pending.length === 0) {
        return { content: [{ type: "text", text: "No pending episodes to distill." }] };
      }
      const spawned = maybeSpawnDistiller(
        s,
        s.dbPath,
        repoRoot,
        defaultLockPath(repoRoot),
        cfg,
        ctx.model ?? lastModel
      );
      return {
        content: [
          {
            type: "text",
            text: spawned
              ? "Started background distillation for pending episodes."
              : "Distillation worker is already running.",
          },
        ],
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
      const updated = s.reanchorRule(
        match.id,
        headSha,
        params.still_valid,
        Date.now(),
        undefined,
        params.still_valid ? hashWatchedFiles(repoRoot, match.watched_files) : undefined
      );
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
    description:
      "Inspect and manage pi-metis memory (status | pause | resume | prune | distill | consolidate | export | skills | apply-skill <name> | model [auto|provider model])",
    handler: async (args, ctx) => {
      const rawArgs = (args || "status").trim();
      const [subRaw, ...rest] = rawArgs.split(/\s+/);
      const sub = subRaw.toLowerCase();
      const { store: s, skillStore: sk, globalSkillStore: gsk, config: cfg } =
        ensureInitialized(ctx);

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
          `Pruned: ${res.decayed} unused rules decayed.`,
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
          cfg,
          ctx.model ?? lastModel
        );
        ctx.ui?.notify?.(
          spawned ? "Background distillation started." : "No pending episodes or distiller already running.",
          "info"
        );
        return;
      }

      if (sub === "consolidate") {
        const spawned = maybeSpawnConsolidator(
          s,
          s.dbPath,
          repoRoot,
          defaultLockPath(repoRoot),
          cfg,
          ctx.model ?? lastModel
        );
        ctx.ui?.notify?.(
          spawned
            ? "Background semantic consolidation started."
            : "Need at least 2 active rules or worker already running.",
          "info"
        );
        return;
      }

      if (sub === "model") {
        if (rest.length === 0) {
          const models =
            ctx.modelRegistry?.getAvailable?.() ?? ctx.modelRegistry?.getAll?.() ?? [];
          if (ctx.ui?.select && models.length > 0) {
            const autoLabel = `auto (use running Pi model${lastModel?.id ? `: ${lastModel.id}` : ""})`;
            const labelMap = new Map<string, { provider: string | null; id: string | null }>();
            labelMap.set(autoLabel, { provider: null, id: null });

            const options = [autoLabel];
            for (const m of models) {
              const label = `${m.provider} — ${m.id}`;
              if (!labelMap.has(label)) {
                labelMap.set(label, { provider: m.provider, id: m.id });
                options.push(label);
              }
            }

            const currentLabel = cfg.distiller.model
              ? `${cfg.distiller.provider ? `${cfg.distiller.provider}/` : ""}${cfg.distiller.model}`
              : "auto";
            const picked = await ctx.ui.select(
              `Select Metis Distiller Model (current: ${currentLabel})`,
              options
            );
            if (!picked) return;

            const entry = labelMap.get(picked);
            if (!entry) return;
            cfg.distiller.provider = entry.provider;
            cfg.distiller.model = entry.id;
            const savedPath = saveGlobalDistillerModel(entry.provider, entry.id);
            ctx.ui.notify?.(
              entry.id
                ? `Distiller model set to ${entry.provider}/${entry.id} (saved to ${savedPath}).`
                : `Distiller model reset to auto (saved to ${savedPath}).`,
              "info"
            );
            return;
          }

          const active = cfg.distiller.model
            ? `${cfg.distiller.provider ? `${cfg.distiller.provider}/` : ""}${cfg.distiller.model}`
            : `auto (running Pi model${lastModel?.id ? `: ${lastModel.provider ? `${lastModel.provider}/` : ""}${lastModel.id}` : ""})`;
          ctx.ui?.notify?.(`Distiller model: ${active}`, "info");
          return;
        }
        if (rest[0] === "auto" || rest[0] === "reset") {
          cfg.distiller.provider = null;
          cfg.distiller.model = null;
          const savedPath = saveGlobalDistillerModel(null, null);
          ctx.ui?.notify?.(`Distiller model reset to auto (saved to ${savedPath}).`, "info");
          return;
        }
        const provider = rest.length >= 2 ? rest[0] : null;
        const model = rest.length >= 2 ? rest.slice(1).join(" ") : rest[0];
        cfg.distiller.provider = provider;
        cfg.distiller.model = model;
        const savedPath = saveGlobalDistillerModel(provider, model);
        ctx.ui?.notify?.(
          `Distiller model set to ${provider ? `${provider} ` : ""}${model} (saved to ${savedPath}).`,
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

      if (sub === "skills") {
        const list = [
          ...sk.listSkills().map((item) => ({ item, isGlobal: false })),
          ...gsk.listSkills().map((item) => ({ item, isGlobal: true })),
        ];
        const msg =
          list.length === 0
            ? "No Metis skills stored yet."
            : list
                .map(
                  ({ item, isGlobal }) =>
                    `• ${item.name} (${isGlobal ? "global, " : ""}conf=${item.confidence.toFixed(2)}): ${item.description}`
                )
                .join("\n");
        ctx.ui?.notify?.(msg, "info");
        return;
      }

      if (sub === "apply-skill" && rest[0]) {
        const dest =
          sk.exportSkillToProject(rest[0], repoRoot) ??
          gsk.exportSkillToProject(rest[0], repoRoot);
        ctx.ui?.notify?.(
          dest ? `Exported skill to ${dest}` : `Skill not found: ${rest[0]}`,
          "info"
        );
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
