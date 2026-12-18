import * as webpushNs from 'web-push';
import type { ApprovalRequest, TaskRecord } from '@agenthub/shared';
import type { AgentHubDatabase, PushSubscriptionRecord } from '../db/database.js';

const webpush = ((webpushNs as unknown as { default?: typeof webpushNs }).default ??
  webpushNs) as typeof webpushNs;

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

const VAPID_KV_KEY = 'web_push_vapid_keys';

export class WebPushService {
  private readonly keys: VapidKeys;

  constructor(private readonly db: AgentHubDatabase) {
    let stored = db.getKv<VapidKeys>(VAPID_KV_KEY);
    if (!stored?.publicKey || !stored?.privateKey) {
      const generated = webpush.generateVAPIDKeys();
      stored = { publicKey: generated.publicKey, privateKey: generated.privateKey };
      db.setKv(VAPID_KV_KEY, stored);
    }
    this.keys = stored;
    webpush.setVapidDetails(
      'mailto:agenthub@localhost',
      this.keys.publicKey,
      this.keys.privateKey,
    );
  }

  getPublicKey(): string {
    return this.keys.publicKey;
  }

  saveSubscription(sub: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
    deviceId: string | null;
  }): PushSubscriptionRecord {
    const record: PushSubscriptionRecord = {
      endpoint: sub.endpoint,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
      deviceId: sub.deviceId,
      createdAt: new Date().toISOString(),
    };
    this.db.upsertPushSubscription(record);
    return record;
  }

  async sendRawNotification(data: {
    title: string;
    body: string;
    url?: string;
    approvalId?: string | null;
    taskId?: string | null;
  }): Promise<{ sent: number; failed: number }> {
    const subs = this.db.listPushSubscriptions();
    if (subs.length === 0) return { sent: 0, failed: 0 };

    const payload = JSON.stringify({
      title: data.title,
      body: data.body.slice(0, 180),
      approvalId: data.approvalId ?? null,
      taskId: data.taskId ?? null,
      url: data.url ?? '/',
    });

    let sent = 0;
    let failed = 0;
    await Promise.allSettled(
      subs.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            payload,
            { TTL: 300 },
          );
          sent += 1;
        } catch (err: unknown) {
          failed += 1;
          const status = (err as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) {
            this.db.deletePushSubscription(sub.endpoint);
          }
        }
      }),
    );
    return { sent, failed };
  }

  async notifyApproval(approval: ApprovalRequest): Promise<{ sent: number; failed: number }> {
    return this.sendRawNotification({
      title: `AgentHub (Cần duyệt): ${approval.title}`,
      body: approval.summary,
      approvalId: approval.id,
      taskId: approval.taskId,
      url: '/',
    });
  }

  async notifyTaskFinished(task: TaskRecord): Promise<{ sent: number; failed: number }> {
    const label =
      task.status === 'review_needed' ? 'Cần xem lại' : task.status === 'completed'
        ? 'Hoàn tất'
        : task.status === 'failed'
          ? 'Thất bại'
          : task.status === 'killed'
            ? 'Đã dừng'
            : task.status;
    return this.sendRawNotification({
      title: `AgentHub [${label}] ${task.executorAgentId}`,
      body: task.title,
      taskId: task.id,
      url: '/',
    });
  }

  async sendTestNotification(): Promise<{ sent: number; failed: number; subscriptions: number }> {
    const subscriptions = this.db.listPushSubscriptions().length;
    const res = await this.sendRawNotification({
      title: 'AgentHub — Thử thông báo thành công',
      body: 'iPhone của bạn sẽ nhận thông báo ngay khi có thẻ chờ duyệt hoặc khi Agent hoàn tất task.',
      url: '/',
    });
    return { ...res, subscriptions };
  }
}
