import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { scanAndRedact } from "./secrets.ts";

export const MAX_SKILL_CHARS = 15_000;

export type SkillStatus = "active" | "stale";

export interface MetisSkill {
  name: string;
  description: string;
  verify_cmd: string | null;
  git_sha: string;
  watched_files: string[];
  file_hashes: Record<string, string>;
  status: SkillStatus;
  confidence: number;
  body: string;
  filePath: string;
}

export function sanitizeSlug(rawName: string): string {
  return rawName
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { meta: {}, body: raw };
  }
  const meta: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) meta[key] = val;
  }
  return { meta, body: match[2].trim() };
}

function serializeSkill(skill: Omit<MetisSkill, "filePath">): string {
  const lines = [
    "---",
    `name: ${skill.name}`,
    `description: ${skill.description}`,
  ];
  if (skill.verify_cmd) {
    lines.push(`verify_cmd: ${skill.verify_cmd}`);
  }
  lines.push(`git_sha: ${skill.git_sha}`);
  if (skill.watched_files.length > 0) {
    lines.push(`watched_files: ${JSON.stringify(skill.watched_files)}`);
  }
  if (Object.keys(skill.file_hashes).length > 0) {
    lines.push(`file_hashes: ${JSON.stringify(skill.file_hashes)}`);
  }
  lines.push(`status: ${skill.status}`);
  lines.push(`confidence: ${skill.confidence.toFixed(2)}`);
  lines.push("---", "", skill.body.trim(), "");
  return lines.join("\n").slice(0, MAX_SKILL_CHARS);
}

function parseWatchedFiles(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
}

function parseFileHashes(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export class SkillStore {
  readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = baseDir;
  }

  private skillPath(slug: string): string {
    return path.join(this.baseDir, slug, "SKILL.md");
  }

  listSkills(): MetisSkill[] {
    if (!fs.existsSync(this.baseDir)) return [];
    const entries = fs.readdirSync(this.baseDir, { withFileTypes: true });
    const skills: MetisSkill[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skill = this.getSkill(entry.name);
      if (skill) skills.push(skill);
    }
    return skills.sort((a, b) => b.confidence - a.confidence);
  }

  getSkill(nameOrSlug: string): MetisSkill | null {
    const slug = sanitizeSlug(nameOrSlug);
    if (!slug) return null;
    const filePath = this.skillPath(slug);
    if (!fs.existsSync(filePath)) return null;

    const raw = fs.readFileSync(filePath, "utf-8");
    const { meta, body } = parseFrontmatter(raw);
    const parsedConf = Number(meta.confidence ?? "0.6");
    const status: SkillStatus = meta.status === "stale" ? "stale" : "active";
    return {
      name: meta.name || slug,
      description: meta.description || "",
      verify_cmd: meta.verify_cmd || null,
      git_sha: meta.git_sha || "none",
      watched_files: parseWatchedFiles(meta.watched_files),
      file_hashes: parseFileHashes(meta.file_hashes),
      status,
      confidence: Number.isFinite(parsedConf) ? parsedConf : 0.6,
      body,
      filePath,
    };
  }

  createSkill(input: {
    name: string;
    description: string;
    content: string;
    verify_cmd?: string | null;
    watched_files?: string[];
    file_hashes?: Record<string, string>;
    git_sha: string;
  }): MetisSkill {
    const slug = sanitizeSlug(input.name);
    if (!slug) {
      throw new Error("Invalid skill name");
    }

    const cleanDesc = scanAndRedact(input.description).sanitized.replace(/\r?\n/g, " ").trim();
    const cleanBody = scanAndRedact(input.content).sanitized.trim();
    const cleanVerify = input.verify_cmd
      ? scanAndRedact(input.verify_cmd).sanitized.replace(/\r?\n/g, " ").trim()
      : null;

    const serialized = serializeSkill({
      name: slug,
      description: cleanDesc,
      verify_cmd: cleanVerify,
      git_sha: input.git_sha,
      watched_files: input.watched_files ?? [],
      file_hashes: input.file_hashes ?? {},
      status: "active",
      confidence: 0.6,
      body: cleanBody,
    });

    const filePath = this.skillPath(slug);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, serialized, "utf-8");
    return this.getSkill(slug)!;
  }

  patchSkill(
    name: string,
    oldText: string,
    newText: string,
    gitSha: string
  ): MetisSkill | null {
    const existing = this.getSkill(name);
    if (!existing) return null;

    const cleanNew = scanAndRedact(newText).sanitized;
    const updatedBody =
      oldText.length > 0 && existing.body.includes(oldText)
        ? existing.body.replace(oldText, cleanNew)
        : `${existing.body}\n\n${cleanNew}`.trim();

    const serialized = serializeSkill({
      name: existing.name,
      description: existing.description,
      verify_cmd: existing.verify_cmd,
      git_sha: gitSha,
      watched_files: existing.watched_files,
      file_hashes: existing.file_hashes,
      status: "active",
      confidence: existing.confidence,
      body: updatedBody,
    });

    fs.writeFileSync(existing.filePath, serialized, "utf-8");
    return this.getSkill(existing.name);
  }

  markSkillsStale(names: string[]): number {
    let changed = 0;
    for (const name of names) {
      const existing = this.getSkill(name);
      if (!existing || existing.status === "stale") continue;
      const serialized = serializeSkill({
        ...existing,
        status: "stale",
      });
      fs.writeFileSync(existing.filePath, serialized, "utf-8");
      changed += 1;
    }
    return changed;
  }

  verifySkill(
    name: string,
    repoRoot: string,
    headSha?: string,
    fileHashes?: Record<string, string>
  ): { passed: boolean; output: string; skill: MetisSkill | null } {
    const existing = this.getSkill(name);
    if (!existing) {
      return { passed: false, output: `Skill not found: ${name}`, skill: null };
    }
    if (!existing.verify_cmd) {
      return {
        passed: false,
        output: `Skill '${existing.name}' has no verify_cmd defined.`,
        skill: existing,
      };
    }

    let passed = false;
    let output = "";
    try {
      output = execSync(existing.verify_cmd, {
        cwd: repoRoot,
        encoding: "utf-8",
        timeout: 30_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      passed = true;
    } catch (err: unknown) {
      passed = false;
      output = err instanceof Error ? err.message : String(err);
    }

    const nextConf = Math.max(
      0,
      Math.min(1, Math.round((existing.confidence + (passed ? 0.1 : -0.15)) * 100) / 100)
    );
    const serialized = serializeSkill({
      name: existing.name,
      description: existing.description,
      verify_cmd: existing.verify_cmd,
      git_sha: passed && headSha ? headSha : existing.git_sha,
      watched_files: existing.watched_files,
      file_hashes: passed && fileHashes ? fileHashes : existing.file_hashes,
      status: passed ? "active" : existing.status,
      confidence: nextConf,
      body: existing.body,
    });
    fs.writeFileSync(existing.filePath, serialized, "utf-8");

    return {
      passed,
      output: output.trim().slice(-1000),
      skill: this.getSkill(existing.name),
    };
  }

  deleteSkill(name: string): boolean {
    const slug = sanitizeSlug(name);
    if (!slug) return false;
    const dir = path.join(this.baseDir, slug);
    if (!fs.existsSync(dir)) return false;
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  }

  exportSkillToProject(name: string, repoRoot: string): string | null {
    const skill = this.getSkill(name);
    if (!skill) return null;
    const dest = path.join(repoRoot, ".pi", "skills", skill.name, "SKILL.md");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(skill.filePath, dest);
    return dest;
  }
}
