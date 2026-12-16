import * as webpushNs from 'web-push';
import type { ApprovalRequest } from '@agenthub/shared';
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

  async notifyApproval(approval: ApprovalRequest): Promise<{ sent: number; failed: number }> {
    const subs = this.db.listPushSubscriptions();
    if (subs.length === 0) return { sent: 0, failed: 0 };

    const payload = JSON.stringify({
      title: `AgentHub: ${approval.title}`,
      body: approval.summary.slice(0, 180),
      approvalId: approval.id,
      taskId: approval.taskId,
      url: '/',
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
}
