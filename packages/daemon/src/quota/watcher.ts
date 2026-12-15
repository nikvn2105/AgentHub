import fs from 'node:fs';
import path from 'node:path';
import { AgentProfile, QuotaSnapshot } from '@agenthub/shared';
import { parseStreamOrJsonlLine } from './parsers.js';

export type QuotaUpdateHandler = (snapshot: QuotaSnapshot) => void;

interface WatchedTarget {
  agentId: string;
  rootDir: string;
  extension: string;
}

export class QuotaRealtimeWatcher {
  private targets: WatchedTarget[] = [];
  private fileOffsets = new Map<string, number>();
  private latestSnapshots = new Map<string, QuotaSnapshot>();
  private timer: NodeJS.Timeout | null = null;
  private readonly onUpdate: QuotaUpdateHandler;

  constructor(onUpdate: QuotaUpdateHandler) {
    this.onUpdate = onUpdate;
  }

  configureProfiles(profiles: AgentProfile[], claudeLogDir?: string): void {
    this.targets = [];
    for (const p of profiles) {
      if (!p.enabled) continue;
      if (p.provider === 'codex' && p.codexHome) {
        this.targets.push({
          agentId: p.id,
          rootDir: path.join(p.codexHome, 'sessions'),
          extension: '.jsonl',
        });
      } else if (p.provider === 'claude') {
        const dir = claudeLogDir ?? path.join(process.env.HOME || process.env.USERPROFILE || '', '.claude');
        if (dir) {
          this.targets.push({
            agentId: p.id,
            rootDir: dir,
            extension: '.jsonl',
          });
        }
      }
    }
  }

  seedSnapshot(snapshot: QuotaSnapshot): void {
    this.latestSnapshots.set(snapshot.agentId, snapshot);
  }

  start(pollIntervalMs = 2000): void {
    this.stop();
    this.scanOnce();
    this.timer = setInterval(() => this.scanOnce(), pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private collectFiles(dir: string, ext: string, out: string[] = [], depth = 0): string[] {
    if (depth > 4 || !fs.existsSync(dir)) return out;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        this.collectFiles(fullPath, ext, out, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(ext)) {
        out.push(fullPath);
      }
    }
    return out;
  }

  scanOnce(): QuotaSnapshot[] {
    const emitted: QuotaSnapshot[] = [];
    for (const target of this.targets) {
      const files = this.collectFiles(target.rootDir, target.extension);
      for (const file of files) {
        let stat: fs.Stats;
        try {
          stat = fs.statSync(file);
        } catch {
          continue;
        }
        const prevOffset = this.fileOffsets.get(file) ?? 0;
        if (stat.size <= prevOffset) continue;

        try {
          const fd = fs.openSync(file, 'r');
          const length = stat.size - prevOffset;
          const buf = Buffer.alloc(length);
          fs.readSync(fd, buf, 0, length, prevOffset);
          fs.closeSync(fd);
          this.fileOffsets.set(file, stat.size);

          const lines = buf.toString('utf8').split(/\r?\n/);
          for (const line of lines) {
            const current = this.latestSnapshots.get(target.agentId) ?? null;
            const parsed = parseStreamOrJsonlLine(target.agentId, line, current, 'watcher_jsonl');
            if (parsed) {
              this.latestSnapshots.set(target.agentId, parsed);
              this.onUpdate(parsed);
              emitted.push(parsed);
            }
          }
        } catch {
          // Skip transient read errors while file is being rotated
        }
      }
    }
    return emitted;
  }

  ingestLiveStreamLine(agentId: string, line: string): QuotaSnapshot | null {
    const current = this.latestSnapshots.get(agentId) ?? null;
    const parsed = parseStreamOrJsonlLine(agentId, line, current, 'watcher_stream');
    if (parsed) {
      this.latestSnapshots.set(agentId, parsed);
      this.onUpdate(parsed);
    }
    return parsed;
  }
}
