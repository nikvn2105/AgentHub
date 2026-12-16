import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentProfile } from '@agenthub/shared';

export interface SkillsReloadResult {
  sourceDir: string;
  skills: string[];
  targetsSynced: number;
  linked: number;
  pruned: number;
}

export interface SharedSkillMeta {
  name: string;
  description: string;
  filePath: string;
  body: string;
}

export const DEFAULT_ALWAYS_ON_SKILLS = ['ponytail:full'];

let cachedCatalog: { sourceDir: string; items: SharedSkillMeta[]; loadedAt: number } | null = null;
const CACHE_TTL_MS = 60_000;

export function resolveSharedSkillsDir(): string {
  return process.env.AGENTHUB_SHARED_SKILLS_DIR?.trim() || path.join(os.homedir(), '.agents', 'skills');
}

function parseSkillMarkdown(folderName: string, filePath: string, raw: string): SharedSkillMeta {
  let name = folderName;
  let description = '';
  let body = raw.trim();

  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    const fm = fmMatch[1];
    body = fmMatch[2].trim();
    const nameLine = fm.match(/^name:\s*(.+)$/m);
    const descLine = fm.match(/^description:\s*(.+)$/m);
    if (nameLine) name = nameLine[1].trim().replace(/^["']|["']$/g, '');
    if (descLine) description = descLine[1].trim().replace(/^["']|["']$/g, '');
  }

  if (!description) {
    const firstLine = body.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith('#')) ?? '';
    description = firstLine.trim().slice(0, 160);
  }
  return { name, description, filePath, body };
}

export function listSharedSkillCatalog(forceReload = false): SharedSkillMeta[] {
  const sourceDir = resolveSharedSkillsDir();
  if (
    !forceReload &&
    cachedCatalog &&
    cachedCatalog.sourceDir === sourceDir &&
    Date.now() - cachedCatalog.loadedAt < CACHE_TTL_MS
  ) {
    return cachedCatalog.items;
  }

  if (!fs.existsSync(sourceDir)) {
    cachedCatalog = { sourceDir, items: [], loadedAt: Date.now() };
    return [];
  }

  const items: SharedSkillMeta[] = [];
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const skillFile = path.join(sourceDir, entry.name, 'SKILL.md');
    if (!fs.existsSync(skillFile)) continue;
    try {
      const raw = fs.readFileSync(skillFile, 'utf8');
      items.push(parseSkillMarkdown(entry.name, skillFile, raw));
    } catch {
      // Skip unreadable skill file
    }
  }
  items.sort((a, b) => a.name.localeCompare(b.name));
  cachedCatalog = { sourceDir, items, loadedAt: Date.now() };
  return items;
}

export function findSharedSkill(skillSpec: string): { meta: SharedSkillMeta; level?: string } | null {
  const [rawName, rawLevel] = skillSpec.trim().split(':');
  const needle = rawName.trim().toLowerCase();
  if (!needle) return null;
  const catalog = listSharedSkillCatalog();
  const meta = catalog.find(
    (s) =>
      s.name.toLowerCase() === needle ||
      path.basename(path.dirname(s.filePath)).toLowerCase() === needle,
  );
  if (!meta) return null;
  const level = rawLevel?.trim() || undefined;
  return { meta, level };
}

/**
 * Detects an explicit `/<skill-name> ...` or `$<skill-name> ...` reference in a prompt
 * when `<skill-name>` matches an installed skill in ~/.agents/skills.
 */
export function extractExplicitSkills(text: string): string[] {
  const catalog = listSharedSkillCatalog();
  if (catalog.length === 0) return [];
  const names = new Map<string, string>();
  for (const s of catalog) {
    names.set(s.name.toLowerCase(), s.name);
    names.set(path.basename(path.dirname(s.filePath)).toLowerCase(), s.name);
  }

  const found = new Set<string>();
  const regex = /(?:^|\s)[/$]([a-zA-Z0-9_-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const key = m[1].toLowerCase();
    const matched = names.get(key);
    if (matched) found.add(matched);
  }
  return [...found];
}

/**
 * Builds the shared Skills instruction block injected into Lead, Executor, and Critic prompts:
 * - Always-on skills (e.g. `ponytail:full`) + explicitly invoked skills get their full SKILL.md embedded.
 * - Remaining installed skills are listed as a compact 1-line catalog with file paths.
 */
export function buildSkillsPromptSection(
  alwaysOnSkills: string[] = DEFAULT_ALWAYS_ON_SKILLS,
  explicitSkillNames: string[] = [],
  includeCatalog = true,
): string {
  const catalog = listSharedSkillCatalog();
  if (catalog.length === 0) return '';

  const embeddedNames = new Set<string>();
  const sections: string[] = [];

  const specs = [...alwaysOnSkills, ...explicitSkillNames];
  for (const spec of specs) {
    const resolved = findSharedSkill(spec);
    if (!resolved) continue;
    if (embeddedNames.has(resolved.meta.name)) continue;
    embeddedNames.add(resolved.meta.name);

    const cappedBody =
      resolved.meta.body.length > 10_000
        ? `${resolved.meta.body.slice(0, 10_000)}\n... [đã cắt bớt]`
        : resolved.meta.body;
    const levelNote = resolved.level
      ? ` — BẮT BUỘC ÁP DỤNG MỨC: ${resolved.level.toUpperCase()}`
      : '';
    sections.push(
      `### SKILL ĐANG BẬT: ${resolved.meta.name}${levelNote}\n${cappedBody}`,
    );
  }

  if (includeCatalog) {
    const remaining = catalog.filter((s) => !embeddedNames.has(s.name));
    if (remaining.length > 0) {
      const listLines = remaining.map(
        (s) => `- **${s.name}**: ${s.description.slice(0, 140)} (đọc \`${s.filePath}\` khi tác vụ liên quan)`,
      );
      sections.push(
        `### MỤC LỤC SKILLS SẴN CÓ (đọc tệp SKILL.md tương ứng nếu công việc khớp):\n${listLines.join('\n')}`,
      );
    }
  }

  if (sections.length === 0) return '';
  return `[SKILLS MẶC ĐỊNH & DÙNG CHUNG CỦA AGENTHUB]\n${sections.join('\n\n')}`;
}

export function syncSharedSkills(profiles: AgentProfile[]): SkillsReloadResult {
  const sourceDir = resolveSharedSkillsDir();
  cachedCatalog = null;
  if (!fs.existsSync(sourceDir)) {
    return { sourceDir, skills: [], targetsSynced: 0, linked: 0, pruned: 0 };
  }

  const skillEntries = fs
    .readdirSync(sourceDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort();

  const skillSet = new Set(skillEntries);
  const targetDirs = new Set<string>();

  for (const p of profiles) {
    if (p.provider === 'codex' && p.codexHome) {
      targetDirs.add(path.join(p.codexHome, 'skills'));
    }
    if (p.provider === 'claude') {
      const claudeDir = p.env?.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude');
      targetDirs.add(path.join(claudeDir, 'skills'));
    }
  }
  targetDirs.add(path.join(os.homedir(), '.codex', 'skills'));
  targetDirs.add(path.join(os.homedir(), '.claude', 'skills'));

  const linkType: fs.symlink.Type = process.platform === 'win32' ? 'junction' : 'dir';
  let linked = 0;
  let pruned = 0;
  let targetsSynced = 0;

  for (const target of targetDirs) {
    if (path.resolve(target).toLowerCase() === path.resolve(sourceDir).toLowerCase()) continue;
    try {
      fs.mkdirSync(target, { recursive: true });
      targetsSynced += 1;

      // Remove broken or stale symlinks/junctions pointing inside sourceDir
      for (const existing of fs.readdirSync(target, { withFileTypes: true })) {
        if (existing.name.startsWith('.')) continue;
        const full = path.join(target, existing.name);
        try {
          const lstat = fs.lstatSync(full);
          if (lstat.isSymbolicLink() && !skillSet.has(existing.name)) {
            fs.rmSync(full, { recursive: true, force: true });
            pruned += 1;
          }
        } catch {
          // Ignore unreadable entries
        }
      }

      // Link missing skills
      for (const skillName of skillEntries) {
        const dest = path.join(target, skillName);
        if (fs.existsSync(dest)) continue;
        try {
          fs.symlinkSync(path.join(sourceDir, skillName), dest, linkType);
          linked += 1;
        } catch {
          // Ignore individual link failure
        }
      }
    } catch {
      // Ignore inaccessible target dir
    }
  }

  // Warm refreshed catalog cache
  listSharedSkillCatalog(true);

  return {
    sourceDir,
    skills: skillEntries,
    targetsSynced,
    linked,
    pruned,
  };
}
