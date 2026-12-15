import { TaskLogEntry } from '@agenthub/shared';
import { AgentHubDatabase, TaskLogBatchItem } from './database.js';

export const DEFAULT_MAX_LINE_BYTES = 8 * 1024;
export const DEFAULT_MAX_LOGS_PER_TASK = 20_000;
export const DEFAULT_FLUSH_INTERVAL_MS = 250;
export const DEFAULT_FLUSH_BATCH_SIZE = 500;

export interface TaskLogBufferOptions {
  maxLineBytes?: number;
  maxLogsPerTask?: number;
  flushIntervalMs?: number;
  flushBatchSize?: number;
}

export function truncateUtf8Line(text: string, maxBytes = DEFAULT_MAX_LINE_BYTES): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '… [đã cắt bớt do vượt quá giới hạn dòng]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const budget = Math.max(0, maxBytes - suffixBytes);
  const buf = Buffer.from(text, 'utf8');
  let end = Math.min(buf.length, budget);
  // Avoid splitting a multi-byte UTF-8 sequence (continuation bytes are 10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8') + suffix;
}

export class TaskLogBuffer {
  private queue: TaskLogBatchItem[] = [];
  private seqByTask = new Map<string, number>();
  private trimmedNotified = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private readonly maxLineBytes: number;
  private readonly maxLogsPerTask: number;
  private readonly flushIntervalMs: number;
  private readonly flushBatchSize: number;

  constructor(
    private readonly db: AgentHubDatabase,
    options: TaskLogBufferOptions = {},
  ) {
    const envMax = Number(process.env.AGENTHUB_MAX_TASK_LOGS);
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.maxLogsPerTask =
      options.maxLogsPerTask ??
      (Number.isInteger(envMax) && envMax > 0 ? envMax : DEFAULT_MAX_LOGS_PER_TASK);
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.flushBatchSize = options.flushBatchSize ?? DEFAULT_FLUSH_BATCH_SIZE;
  }

  private nextSeq(taskId: string): number {
    let seq = this.seqByTask.get(taskId);
    if (seq === undefined) {
      seq = this.db.getMaxTaskLogSeq(taskId);
    }
    seq += 1;
    this.seqByTask.set(taskId, seq);
    return seq;
  }

  enqueue(
    taskId: string,
    stream: TaskLogEntry['stream'],
    rawText: string,
    ts = new Date().toISOString(),
  ): TaskLogEntry {
    const text = truncateUtf8Line(rawText, this.maxLineBytes);
    const seq = this.nextSeq(taskId);
    this.queue.push({ taskId, seq, ts, stream, text });

    if (this.maxLogsPerTask > 0 && seq > this.maxLogsPerTask && !this.trimmedNotified.has(taskId)) {
      this.trimmedNotified.add(taskId);
      const noticeSeq = this.nextSeq(taskId);
      this.queue.push({
        taskId,
        seq: noticeSeq,
        ts,
        stream: 'system',
        text: `Log của task đã vượt quá giới hạn ${this.maxLogsPerTask} dòng; các dòng cũ nhất đã được cắt bớt.`,
      });
    }

    if (this.queue.length >= this.flushBatchSize) {
      this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.flushIntervalMs);
      this.timer.unref?.();
    }

    return { seq, timestamp: ts, stream, text };
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.queue.length === 0) return;
    const batch = this.queue;
    this.queue = [];
    this.db.appendTaskLogsBatch(batch, this.maxLogsPerTask);
  }
}
