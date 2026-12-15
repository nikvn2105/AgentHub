import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { PairedDevice, PairingSessionInfo } from '@agenthub/shared';
import { AgentHubDatabase, AuthLockoutRecord } from '../db/database.js';

interface PairingCodeRecord {
  code: string;
  expiresAtMs: number;
  used: boolean;
}

export interface JwtPayload {
  sub: string; // deviceId
  name: string;
  scope: 'remote' | 'shell';
  iat: number;
  exp: number;
}

export type VerifyJwtDetailedResult =
  | { ok: true; payload: JwtPayload }
  | { ok: false; code?: 'REPAIR_REQUIRED'; error: string };

const SHELL_PIN_REGEX = /^\d{6,32}$/;
const MAX_LOCKOUT_MS = 24 * 60 * 60_000; // 24 hours cap
export const REMOTE_ACCESS_TTL_SEC = 24 * 3600; // 24 hours
export const REMOTE_REFRESH_TTL_SEC = 30 * 24 * 3600; // 30 days

export interface WsTicketRecord {
  scope: 'admin' | 'remote';
  actor: string;
  deviceId?: string;
  expiresAtMs: number;
}

export const WS_TICKET_TTL_SEC = 30;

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

function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export class RemoteAuthManager {
  private pairingCodes = new Map<string, PairingCodeRecord>();
  private wsTickets = new Map<string, WsTicketRecord>();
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

  private issueRefreshTokenForDevice(deviceId: string): string {
    const rawRefresh = base64UrlEncode(crypto.randomBytes(32));
    const now = Date.now();
    this.db.upsertRefreshToken({
      deviceId,
      tokenHash: hashToken(rawRefresh),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + REMOTE_REFRESH_TTL_SEC * 1000).toISOString(),
      revoked: false,
    });
    return rawRefresh;
  }

  private issueAccessTokenForDevice(device: PairedDevice): { token: string; expiresAt: string } {
    const nowSec = Math.floor(Date.now() / 1000);
    const expSec = nowSec + REMOTE_ACCESS_TTL_SEC;
    const token = this.signJwt({
      sub: device.id,
      name: device.name,
      scope: 'remote',
      iat: nowSec,
      exp: expSec,
    });
    return { token, expiresAt: new Date(expSec * 1000).toISOString() };
  }

  verifyJwtDetailed(token: string, expectedScope?: 'remote' | 'shell'): VerifyJwtDetailedResult {
    const parts = token.split('.');
    if (parts.length !== 3) {
      return { ok: false, error: 'Token không hợp lệ.' };
    }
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
      return { ok: false, error: 'Chữ ký token không hợp lệ.' };
    }

    try {
      const payload = JSON.parse(base64UrlDecode(body)) as JwtPayload;
      if (expectedScope && payload.scope !== expectedScope) {
        return { ok: false, error: 'Scope token không phù hợp.' };
      }

      // Reject legacy 30-day JWTs (> 24h TTL) and prompt re-pairing cleanly
      if (
        payload.scope === 'remote' &&
        typeof payload.exp === 'number' &&
        typeof payload.iat === 'number' &&
        payload.exp - payload.iat > REMOTE_ACCESS_TTL_SEC + 60
      ) {
        return {
          ok: false,
          code: 'REPAIR_REQUIRED',
          error:
            'Phiên đăng nhập từ xa cũ đã hết hiệu lực do nâng cấp bảo mật (JWT 24 giờ + Refresh Token). Vui lòng ghép nối lại bằng mã QR mới.',
        };
      }

      if (Date.now() / 1000 >= payload.exp) {
        return {
          ok: false,
          code: 'REPAIR_REQUIRED',
          error: 'Phiên đăng nhập từ xa đã hết hạn. Vui lòng làm mới phiên hoặc ghép nối lại bằng mã QR.',
        };
      }

      const device = this.db.getPairedDevice(payload.sub);
      if (!device || device.revoked) {
        return {
          ok: false,
          code: 'REPAIR_REQUIRED',
          error: 'Thiết bị từ xa đã bị thu hồi hoặc không tồn tại. Vui lòng ghép nối lại bằng mã QR mới.',
        };
      }
      return { ok: true, payload };
    } catch {
      return { ok: false, error: 'Payload token không hợp lệ.' };
    }
  }

  verifyJwt(token: string, expectedScope?: 'remote' | 'shell'): JwtPayload | null {
    const res = this.verifyJwtDetailed(token, expectedScope);
    return res.ok ? res.payload : null;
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
  ):
    | { ok: true; token: string; refreshToken: string; expiresAt: string; device: PairedDevice }
    | { ok: false; error: string; status: number } {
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

    const { token, expiresAt } = this.issueAccessTokenForDevice(device);
    const refreshToken = this.issueRefreshTokenForDevice(device.id);

    return { ok: true, token, refreshToken, expiresAt, device };
  }

  refreshRemoteSession(
    refreshToken: string,
    clientKey: string,
  ):
    | { ok: true; token: string; refreshToken: string; expiresAt: string; device: PairedDevice }
    | { ok: false; code?: 'REPAIR_REQUIRED'; error: string; status: number } {
    const lockKey = `refresh:${clientKey}`;
    const rl = this.isRateLimited(lockKey);
    if (rl.limited) {
      return {
        ok: false,
        error: `Quá nhiều yêu cầu làm mới phiên không hợp lệ. Vui lòng thử lại sau ${rl.retryAfterSec}s.`,
        status: 429,
      };
    }

    const trimmed = refreshToken.trim();
    if (!trimmed) {
      this.recordFailure(lockKey);
      return {
        ok: false,
        code: 'REPAIR_REQUIRED',
        error: 'Thiếu refresh token. Vui lòng ghép nối lại bằng mã QR mới.',
        status: 401,
      };
    }

    const stored = this.db.getRefreshTokenByHash(hashToken(trimmed));
    if (!stored || stored.revoked || Date.now() >= Date.parse(stored.expiresAt)) {
      this.recordFailure(lockKey);
      return {
        ok: false,
        code: 'REPAIR_REQUIRED',
        error: 'Refresh token không hợp lệ, đã hết hạn hoặc bị thu hồi. Vui lòng ghép nối lại bằng mã QR mới.',
        status: 401,
      };
    }

    const device = this.db.getPairedDevice(stored.deviceId);
    if (!device || device.revoked) {
      this.db.revokeRefreshTokensForDevice(stored.deviceId);
      return {
        ok: false,
        code: 'REPAIR_REQUIRED',
        error: 'Thiết bị đã bị thu hồi. Vui lòng ghép nối lại bằng mã QR mới.',
        status: 401,
      };
    }

    this.clearFailures(lockKey);
    const updatedDevice: PairedDevice = {
      ...device,
      lastSeenAt: new Date().toISOString(),
    };
    this.db.upsertPairedDevice(updatedDevice);

    const { token, expiresAt } = this.issueAccessTokenForDevice(updatedDevice);
    const rotatedRefreshToken = this.issueRefreshTokenForDevice(updatedDevice.id);

    return {
      ok: true,
      token,
      refreshToken: rotatedRefreshToken,
      expiresAt,
      device: updatedDevice,
    };
  }

  listDevices(): PairedDevice[] {
    return this.db.listPairedDevices();
  }

  revokeDevice(deviceId: string): boolean {
    const device = this.db.getPairedDevice(deviceId);
    if (!device) return false;
    this.db.upsertPairedDevice({ ...device, revoked: true });
    this.db.revokeRefreshTokensForDevice(deviceId);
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

  // Single-use 30-second WebSocket tickets
  issueWsTicket(
    actor: { scope: 'admin' | 'remote'; actor: string; deviceId?: string },
    ttlSec = WS_TICKET_TTL_SEC,
  ): { ticket: string; expiresAt: string } {
    const now = Date.now();
    for (const [k, rec] of this.wsTickets.entries()) {
      if (rec.expiresAtMs <= now) {
        this.wsTickets.delete(k);
      }
    }
    const ticket = base64UrlEncode(crypto.randomBytes(32));
    const expiresAtMs = now + ttlSec * 1000;
    this.wsTickets.set(ticket, {
      scope: actor.scope,
      actor: actor.actor,
      deviceId: actor.deviceId,
      expiresAtMs,
    });
    return {
      ticket,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  consumeWsTicket(ticket: string): WsTicketRecord | null {
    const trimmed = ticket.trim();
    if (!trimmed) return null;
    const record = this.wsTickets.get(trimmed);
    if (!record) return null;
    // Always delete immediately (single-use)
    this.wsTickets.delete(trimmed);
    if (Date.now() > record.expiresAtMs) {
      return null;
    }
    if (record.scope === 'remote' && record.deviceId) {
      const device = this.db.getPairedDevice(record.deviceId);
      if (!device || device.revoked) return null;
    }
    return record;
  }
}
