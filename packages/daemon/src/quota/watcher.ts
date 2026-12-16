import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentProfile, QuotaSnapshot } from '@agenthub/shared';
import { AgentHubDatabase, WatcherOffsetRecord } from '../db/database.js';
import { parseStreamOrJsonlLine } from './parsers.js';

export type QuotaUpdateHandler = (snapshot: QuotaSnapshot) => void;

export const WATCHER_INITIAL_TAIL_BYTES = 64 * 1024;
export const WATCHER_MAX_CHUNK_BYTES = 1024 * 1024;

interface WatchedTarget {
  agentId: string;
  rootDir: string;
  extension: string;
}

export class QuotaRealtimeWatcher {
  private targets: WatchedTarget[] = [];
  private memoryOffsets = new Map<string, WatcherOffsetRecord>();
  private latestSnapshots = new Map<string, QuotaSnapshot>();
  private timer: NodeJS.Timeout | null = null;
  private scanning = false;
  private readonly onUpdate: QuotaUpdateHandler;
  private readonly db?: AgentHubDatabase;

  constructor(onUpdate: QuotaUpdateHandler, db?: AgentHubDatabase) {
    this.onUpdate = onUpdate;
    this.db = db;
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
        const dir =
          claudeLogDir ??
          p.env?.CLAUDE_CONFIG_DIR?.trim() ??
          process.env.CLAUDE_CONFIG_DIR?.trim() ??
          path.join(os.homedir(), '.claude');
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
    void this.scanOnce();
    this.timer = setInterval(() => {
      void this.scanOnce();
    }, pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private loadOffset(filePath: string): WatcherOffsetRecord | null {
    return this.db ? this.db.getWatcherOffset(filePath) : (this.memoryOffsets.get(filePath) ?? null);
  }

  private saveOffset(record: WatcherOffsetRecord): void {
    if (this.db) {
      this.db.upsertWatcherOffset(record);
    } else {
      this.memoryOffsets.set(record.filePath, record);
    }
  }

  private async collectFiles(
    dir: string,
    ext: string,
    out: string[] = [],
    depth = 0,
  ): Promise<string[]> {
    if (depth > 4) return out;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await this.collectFiles(fullPath, ext, out, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(ext)) {
        out.push(fullPath);
      }
    }
    return out;
  }

  async scanOnce(): Promise<QuotaSnapshot[]> {
    if (this.scanning) return [];
    this.scanning = true;
    const emitted: QuotaSnapshot[] = [];

    try {
      for (const target of this.targets) {
        const files = await this.collectFiles(target.rootDir, target.extension);
        for (const file of files) {
          const fileSnapshots = await this.readFileIncremental(target.agentId, file);
          for (const snap of fileSnapshots) {
            emitted.push(snap);
          }
        }
      }
      return emitted;
    } finally {
      this.scanning = false;
    }
  }

  private async readFileIncremental(agentId: string, file: string): Promise<QuotaSnapshot[]> {
    let stat;
    try {
      stat = await fs.stat(file, { bigint: true });
    } catch {
      return [];
    }

    const size = Number(stat.size);
    const mtimeMs = Number(stat.mtimeMs);
    const fileId = stat.ino > 0n ? `${stat.dev.toString()}:${stat.ino.toString()}` : null;
    const saved = this.loadOffset(file);

    let readOffset: number;
    let dropFirstPartialLine = false;

    if (!saved) {
      // New file: jump to the last ~64 KB instead of reading entire history
      if (size > WATCHER_INITIAL_TAIL_BYTES) {
        readOffset = size - WATCHER_INITIAL_TAIL_BYTES;
        dropFirstPartialLine = true;
      } else {
        readOffset = 0;
      }
    } else {
      const rotated =
        size < saved.offset || (saved.fileId !== null && fileId !== null && saved.fileId !== fileId);
      readOffset = rotated ? 0 : saved.offset;
    }

    if (size <= readOffset) {
      if (!saved || saved.size !== size || saved.mtimeMs !== mtimeMs || saved.fileId !== fileId) {
        this.saveOffset({
          filePath: file,
          offset: readOffset,
          size,
          mtimeMs,
          fileId,
          updatedAt: new Date().toISOString(),
        });
      }
      return [];
    }

    const toRead = Math.min(size - readOffset, WATCHER_MAX_CHUNK_BYTES);
    let bytesRead = 0;
    const buf = Buffer.allocUnsafe(toRead);

    let handle: fs.FileHandle | null = null;
    try {
      handle = await fs.open(file, 'r');
      const res = await handle.read(buf, 0, toRead, readOffset);
      bytesRead = res.bytesRead;
    } catch {
      return [];
    } finally {
      await handle?.close().catch(() => {});
    }

    if (bytesRead <= 0) return [];
    const slice = buf.subarray(0, bytesRead);
    const lastNewline = slice.lastIndexOf(0x0a);

    if (lastNewline === -1) {
      // No complete line yet: keep offset before the partial line unless chunk hit 1 MB limit
      const nextOffset = bytesRead >= WATCHER_MAX_CHUNK_BYTES ? readOffset + bytesRead : readOffset;
      this.saveOffset({
        filePath: file,
        offset: nextOffset,
        size,
        mtimeMs,
        fileId,
        updatedAt: new Date().toISOString(),
      });
      return [];
    }

    let parseStart = 0;
    if (dropFirstPartialLine) {
      const firstNewline = slice.indexOf(0x0a);
      if (firstNewline !== -1 && firstNewline < lastNewline) {
        parseStart = firstNewline + 1;
      } else {
        // Only a single partial line ended in this 64 KB tail
        this.saveOffset({
          filePath: file,
          offset: readOffset + lastNewline + 1,
          size,
          mtimeMs,
          fileId,
          updatedAt: new Date().toISOString(),
        });
        return [];
      }
    }

    const completeText = slice.subarray(parseStart, lastNewline).toString('utf8');
    const newOffset = readOffset + lastNewline + 1;

    this.saveOffset({
      filePath: file,
      offset: newOffset,
      size,
      mtimeMs,
      fileId,
      updatedAt: new Date().toISOString(),
    });

    const emitted: QuotaSnapshot[] = [];
    for (const line of completeText.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const current = this.latestSnapshots.get(agentId) ?? null;
      const parsed = parseStreamOrJsonlLine(agentId, line, current, 'rollout_file');
      if (parsed) {
        this.latestSnapshots.set(agentId, parsed);
        this.onUpdate(parsed);
        emitted.push(parsed);
      }
    }
    return emitted;
  }

  ingestLiveStreamLine(agentId: string, line: string): QuotaSnapshot | null {
    const current = this.latestSnapshots.get(agentId) ?? null;
    const parsed = parseStreamOrJsonlLine(agentId, line, current, 'live_stream');
    if (parsed) {
      this.latestSnapshots.set(agentId, parsed);
      this.onUpdate(parsed);
    }
    return parsed;
  }
}
