import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { PairedDevice, PairingSessionInfo } from '@agenthub/shared';
import { AgentHubDatabase, AuthLockoutRecord } from '../db/database.js';

interface PairingCodeRecord {
  code: string;
  expiresAtMs: number;
  used: boolean;
}

interface JwtPayload {
  sub: string; // deviceId
  name: string;
  scope: 'remote' | 'shell';
  iat: number;
  exp: number;
}

const SHELL_PIN_REGEX = /^\d{6,32}$/;
const MAX_LOCKOUT_MS = 24 * 60 * 60_000; // 24 hours cap

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(input: string): string {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
}

export class RemoteAuthManager {
  private pairingCodes = new Map<string, PairingCodeRecord>();
  private readonly maxFailures: number;
  private readonly lockoutMs: number;
  private readonly windowMs: number;

  constructor(
    private readonly db: AgentHubDatabase,
    options: { maxFailures?: number; lockoutMs?: number; windowMs?: number } = {},
  ) {
    this.maxFailures = options.maxFailures ?? 5;
    this.lockoutMs = options.lockoutMs ?? 5 * 60_000;
    this.windowMs = options.windowMs ?? 15 * 60_000;
  }

  private getJwtSecret(): string {
    let secret = this.db.getKv<string>('remote_jwt_secret');
    if (!secret) {
      secret = crypto.randomBytes(32).toString('hex');
      this.db.setKv('remote_jwt_secret', secret);
    }
    return secret;
  }

  private signJwt(payload: JwtPayload): string {
    const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = base64UrlEncode(JSON.stringify(payload));
    const sig = crypto
      .createHmac('sha256', this.getJwtSecret())
      .update(`${header}.${body}`)
      .digest();
    return `${header}.${body}.${base64UrlEncode(sig)}`;
  }

  verifyJwt(token: string, expectedScope?: 'remote' | 'shell'): JwtPayload | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const expectedSig = base64UrlEncode(
      crypto
        .createHmac('sha256', this.getJwtSecret())
        .update(`${header}.${body}`)
        .digest(),
    );
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }

    try {
      const payload = JSON.parse(base64UrlDecode(body)) as JwtPayload;
      if (Date.now() / 1000 >= payload.exp) return null;
      if (expectedScope && payload.scope !== expectedScope) return null;
      const device = this.db.getPairedDevice(payload.sub);
      if (!device || device.revoked) return null;
      return payload;
    } catch {
      return null;
    }
  }

  // Persistent SQLite progressive brute-force rate limiting (survives daemon restart)
  isRateLimited(lockKey: string, nowMs = Date.now()): { limited: boolean; retryAfterSec: number } {
    const record = this.db.getAuthLockout(lockKey);
    if (!record) return { limited: false, retryAfterSec: 0 };
    if (record.lockedUntilMs > nowMs) {
      return {
        limited: true,
        retryAfterSec: Math.ceil((record.lockedUntilMs - nowMs) / 1000),
      };
    }
    if (record.lockoutLevel === 0 && nowMs - record.windowStartMs > this.windowMs) {
      this.db.deleteAuthLockout(lockKey);
    }
    return { limited: false, retryAfterSec: 0 };
  }

  recordFailure(lockKey: string, nowMs = Date.now()): AuthLockoutRecord {
    const existing = this.db.getAuthLockout(lockKey);
    let failures = 1;
    let lockoutLevel = existing?.lockoutLevel ?? 0;
    let lockedUntilMs = existing?.lockedUntilMs ?? 0;
    let windowStartMs = nowMs;

    if (existing && nowMs - existing.windowStartMs <= this.windowMs) {
      failures = existing.failures + 1;
      windowStartMs = existing.windowStartMs;
    } else if (existing && existing.lockoutLevel > 0) {
      // Keep progressive lockout level if previous lockout occurred recently
      failures = 1;
      windowStartMs = nowMs;
    }

    if (failures >= this.maxFailures) {
      lockoutLevel += 1;
      const duration = Math.min(this.lockoutMs * Math.pow(2, lockoutLevel - 1), MAX_LOCKOUT_MS);
      lockedUntilMs = nowMs + duration;
      failures = 0;
    }

    return this.db.upsertAuthLockout({
      lockKey,
      failures,
      lockoutLevel,
      lockedUntilMs,
      windowStartMs,
      updatedAt: new Date(nowMs).toISOString(),
    });
  }

  clearFailures(lockKey: string): void {
    this.db.deleteAuthLockout(lockKey);
  }

  // QR Pairing
  async createPairingSession(
    baseUrl: string,
    ttlSec = 300,
  ): Promise<PairingSessionInfo & { qrSvg: string }> {
    const code = crypto.randomBytes(12).toString('hex');
    const expiresAtMs = Date.now() + ttlSec * 1000;
    this.pairingCodes.set(code, { code, expiresAtMs, used: false });

    const cleanBase = baseUrl.replace(/\/+$/, '');
    const pairingUrl = `${cleanBase}/?pair=${encodeURIComponent(code)}`;
    const qrPayload = pairingUrl;
    const qrSvg = await QRCode.toString(qrPayload, {
      type: 'svg',
      margin: 1,
      width: 220,
    });

    return {
      code,
      expiresAt: new Date(expiresAtMs).toISOString(),
      pairingUrl,
      qrPayload,
      qrSvg,
    };
  }

  exchangePairingCode(
    code: string,
    deviceName: string,
    userAgent: string,
    clientKey: string,
  ): { ok: true; token: string; device: PairedDevice } | { ok: false; error: string; status: number } {
    const lockKey = `pair:${clientKey}`;
    const rl = this.isRateLimited(lockKey);
    if (rl.limited) {
      return {
        ok: false,
        error: `Quá nhiều lần thử sai. Vui lòng thử lại sau ${rl.retryAfterSec} giây.`,
        status: 429,
      };
    }

    const record = this.pairingCodes.get(code);
    if (!record || record.used || Date.now() > record.expiresAtMs) {
      this.recordFailure(lockKey);
      return { ok: false, error: 'Mã ghép nối không hợp lệ hoặc đã hết hạn.', status: 401 };
    }

    record.used = true;
    this.clearFailures(lockKey);

    const nowIso = new Date().toISOString();
    const device: PairedDevice = {
      id: `dev_${crypto.randomBytes(8).toString('hex')}`,
      name: deviceName.trim() || 'iPhone Remote',
      userAgent: userAgent || 'unknown',
      createdAt: nowIso,
      lastSeenAt: nowIso,
      revoked: false,
    };
    this.db.upsertPairedDevice(device);

    const nowSec = Math.floor(Date.now() / 1000);
    const token = this.signJwt({
      sub: device.id,
      name: device.name,
      scope: 'remote',
      iat: nowSec,
      exp: nowSec + 30 * 24 * 3600,
    });

    return { ok: true, token, device };
  }

  listDevices(): PairedDevice[] {
    return this.db.listPairedDevices();
  }

  revokeDevice(deviceId: string): boolean {
    const device = this.db.getPairedDevice(deviceId);
    if (!device) return false;
    this.db.upsertPairedDevice({ ...device, revoked: true });
    return true;
  }

  // Separate Shell PIN protection for remote PTY input
  hasShellPin(): boolean {
    return Boolean(this.db.getKv<string>('shell_pin_hash'));
  }

  private matchesStoredShellPin(candidatePin: string): boolean {
    const salt = this.db.getKv<string>('shell_pin_salt');
    const storedHash = this.db.getKv<string>('shell_pin_hash');
    if (!salt || !storedHash) return false;
    const candidate = crypto.scryptSync(candidatePin.trim(), salt, 64);
    const storedBuf = Buffer.from(storedHash, 'hex');
    return candidate.length === storedBuf.length && crypto.timingSafeEqual(candidate, storedBuf);
  }

  setShellPin(newPin: string, oldPin?: string): void {
    const normalized = newPin.trim();
    if (!SHELL_PIN_REGEX.test(normalized)) {
      throw new Error('Shell PIN phải gồm tối thiểu 6 chữ số (chỉ chứa ký tự số 0-9).');
    }
    if (this.hasShellPin()) {
      if (!oldPin || !this.matchesStoredShellPin(oldPin)) {
        const err = new Error('Bắt buộc nhập chính xác Shell PIN cũ trước khi đổi PIN mới.') as Error & {
          status?: number;
        };
        err.status = 403;
        throw err;
      }
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(normalized, salt, 64).toString('hex');
    this.db.setKv('shell_pin_salt', salt);
    this.db.setKv('shell_pin_hash', hash);
  }

  verifyShellPin(
    pin: string,
    deviceOrActorKey: string,
    clientIp = 'local',
  ): { ok: true } | { ok: false; error: string; status: number } {
    const lockKey = `pin:${deviceOrActorKey}:${clientIp}`;
    const rl = this.isRateLimited(lockKey);
    if (rl.limited) {
      return {
        ok: false,
        error: `Shell PIN tạm khóa do nhập sai nhiều lần. Thử lại sau ${rl.retryAfterSec}s.`,
        status: 429,
      };
    }

    if (!this.hasShellPin()) {
      return {
        ok: false,
        error: 'Shell PIN chưa được thiết lập trên máy chủ. Hãy cấu hình PIN trong mục Ghép nối từ xa.',
        status: 403,
      };
    }

    if (!this.matchesStoredShellPin(pin)) {
      const updated = this.recordFailure(lockKey);
      if (updated.lockedUntilMs > Date.now()) {
        const retrySec = Math.ceil((updated.lockedUntilMs - Date.now()) / 1000);
        return {
          ok: false,
          error: `Shell PIN tạm khóa do nhập sai nhiều lần. Thử lại sau ${retrySec}s.`,
          status: 429,
        };
      }
      return { ok: false, error: 'Shell PIN không chính xác.', status: 403 };
    }

    this.clearFailures(lockKey);
    return { ok: true };
  }

  unlockShellSession(
    remoteToken: string,
    pin: string,
    clientIp: string,
    ttlSec = 900,
  ): { ok: true; shellToken: string; expiresAt: string } | { ok: false; error: string; status: number } {
    const remotePayload = this.verifyJwt(remoteToken, 'remote');
    if (!remotePayload) {
      return { ok: false, error: 'Phiên đăng nhập từ xa không hợp lệ.', status: 401 };
    }

    const pinResult = this.verifyShellPin(pin, remotePayload.sub, clientIp);
    if (!pinResult.ok) return pinResult;

    const nowSec = Math.floor(Date.now() / 1000);
    const expSec = nowSec + ttlSec;
    const shellToken = this.signJwt({
      sub: remotePayload.sub,
      name: remotePayload.name,
      scope: 'shell',
      iat: nowSec,
      exp: expSec,
    });

    return {
      ok: true,
      shellToken,
      expiresAt: new Date(expSec * 1000).toISOString(),
    };
  }

  verifyShellAccess(shellToken: string | undefined): boolean {
    if (!shellToken) return false;
    return this.verifyJwt(shellToken, 'shell') !== null;
  }
}
