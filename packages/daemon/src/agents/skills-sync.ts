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

export function resolveSharedSkillsDir(): string {
  return process.env.AGENTHUB_SHARED_SKILLS_DIR?.trim() || path.join(os.homedir(), '.agents', 'skills');
}

export function syncSharedSkills(profiles: AgentProfile[]): SkillsReloadResult {
  const sourceDir = resolveSharedSkillsDir();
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

  return {
    sourceDir,
    skills: skillEntries,
    targetsSynced,
    linked,
    pruned,
  };
}
