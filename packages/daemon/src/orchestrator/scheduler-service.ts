import crypto from 'node:crypto';
import { QuotaSnapshot, ScheduledJob, ScheduleTriggerKind } from '@agenthub/shared';
import { AgentHubDatabase } from '../db/database.js';

const SCHEDULES_KV_KEY = 'scheduled_jobs_v1';

export class TaskSchedulerService {
  private timer: NodeJS.Timeout | null = null;
  private runningIds = new Set<string>();

  constructor(
    private readonly db: AgentHubDatabase,
    private readonly getSnapshots: () => Record<string, QuotaSnapshot>,
    private readonly onTrigger: (job: ScheduledJob) => Promise<string>,
  ) {}

  list(): ScheduledJob[] {
    const raw = this.db.getKv<ScheduledJob[]>(SCHEDULES_KV_KEY);
    return Array.isArray(raw) ? raw : [];
  }

  private saveAll(jobs: ScheduledJob[]): void {
    this.db.setKv(SCHEDULES_KV_KEY, jobs);
  }

  private computeNextQuotaResetIso(): string | null {
    const snaps = Object.values(this.getSnapshots());
    let earliestMs: number | null = null;
    const now = Date.now();
    for (const s of snaps) {
      if (!s.resetsAt) continue;
      const ms = Date.parse(s.resetsAt);
      if (Number.isFinite(ms) && ms > now && (earliestMs === null || ms < earliestMs)) {
        earliestMs = ms;
      }
    }
    return earliestMs ? new Date(earliestMs + 5_000).toISOString() : null;
  }

  create(input: {
    name: string;
    prompt: string;
    repoId?: string | null;
    triggerKind: ScheduleTriggerKind;
    runAt?: string | null;
    everyMinutes?: number | null;
  }): ScheduledJob {
    const now = new Date();
    const nowIso = now.toISOString();
    let nextRunAt: string | null = null;
    let runAt: string | null = null;
    let everyMinutes: number | null = null;

    if (input.triggerKind === 'once') {
      const parsed = input.runAt ? Date.parse(input.runAt) : NaN;
      if (!Number.isFinite(parsed)) {
        throw new Error('Thời điểm chạy (runAt) không hợp lệ.');
      }
      runAt = new Date(parsed).toISOString();
      nextRunAt = runAt;
    } else if (input.triggerKind === 'interval') {
      const mins = Math.max(5, Math.min(10_080, Math.trunc(Number(input.everyMinutes ?? 60))));
      everyMinutes = mins;
      nextRunAt = new Date(now.getTime() + mins * 60_000).toISOString();
    } else if (input.triggerKind === 'quota_reset') {
      nextRunAt = this.computeNextQuotaResetIso() ?? new Date(now.getTime() + 60_000).toISOString();
    }

    const job: ScheduledJob = {
      id: `sch_${crypto.randomBytes(6).toString('hex')}`,
      name: input.name.trim().slice(0, 80) || input.prompt.trim().slice(0, 48),
      prompt: input.prompt.trim(),
      repoId: input.repoId ?? this.db.getSettings().activeRepoId ?? null,
      triggerKind: input.triggerKind,
      runAt,
      everyMinutes,
      enabled: true,
      lastRunAt: null,
      nextRunAt,
      lastResult: null,
      createdAt: nowIso,
    };
    const jobs = [job, ...this.list()];
    this.saveAll(jobs);
    return job;
  }

  toggle(id: string): ScheduledJob | null {
    const jobs = this.list();
    const idx = jobs.findIndex((j) => j.id === id);
    if (idx === -1) return null;
    const cur = jobs[idx];
    const enabled = !cur.enabled;
    let nextRunAt = cur.nextRunAt;
    if (enabled) {
      if (cur.triggerKind === 'interval' && cur.everyMinutes) {
        nextRunAt = new Date(Date.now() + cur.everyMinutes * 60_000).toISOString();
      } else if (cur.triggerKind === 'quota_reset') {
        nextRunAt = this.computeNextQuotaResetIso() ?? new Date(Date.now() + 60_000).toISOString();
      }
    }
    const updated: ScheduledJob = { ...cur, enabled, nextRunAt };
    jobs[idx] = updated;
    this.saveAll(jobs);
    return updated;
  }

  remove(id: string): boolean {
    const jobs = this.list();
    const filtered = jobs.filter((j) => j.id !== id);
    if (filtered.length === jobs.length) return false;
    this.saveAll(filtered);
    return true;
  }

  start(pollMs = 30_000): void {
    this.stop();
    this.timer = setInterval(() => {
      void this.tick();
    }, pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(nowMs = Date.now()): Promise<number> {
    const jobs = this.list();
    let triggered = 0;

    for (const job of jobs) {
      if (!job.enabled || this.runningIds.has(job.id)) continue;
      const dueMs = job.nextRunAt ? Date.parse(job.nextRunAt) : NaN;
      if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;

      this.runningIds.add(job.id);
      triggered += 1;
      try {
        const resultMsg = await this.onTrigger(job);
        const latest = this.list();
        const i = latest.findIndex((x) => x.id === job.id);
        if (i !== -1) {
          const runIso = new Date(nowMs).toISOString();
          const keepEnabled = job.triggerKind === 'interval';
          latest[i] = {
            ...latest[i],
            enabled: keepEnabled,
            lastRunAt: runIso,
            nextRunAt:
              keepEnabled && job.everyMinutes
                ? new Date(nowMs + job.everyMinutes * 60_000).toISOString()
                : null,
            lastResult: resultMsg.slice(0, 200),
          };
          this.saveAll(latest);
        }
      } catch (err: unknown) {
        const latest = this.list();
        const i = latest.findIndex((x) => x.id === job.id);
        if (i !== -1) {
          latest[i] = {
            ...latest[i],
            lastRunAt: new Date(nowMs).toISOString(),
            lastResult: `Lỗi: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200),
          };
          this.saveAll(latest);
        }
      } finally {
        this.runningIds.delete(job.id);
      }
    }

    return triggered;
  }
}
