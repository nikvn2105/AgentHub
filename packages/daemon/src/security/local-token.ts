import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function resolveLocalTokenPath(explicitPath?: string): string {
  if (explicitPath && explicitPath.trim()) {
    return path.resolve(explicitPath.trim());
  }
  if (process.env.AGENTHUB_LOCAL_TOKEN_PATH && process.env.AGENTHUB_LOCAL_TOKEN_PATH.trim()) {
    return path.resolve(process.env.AGENTHUB_LOCAL_TOKEN_PATH.trim());
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'AgentHub', 'local.token');
  }
  return path.join(os.homedir(), '.agenthub', 'local.token');
}

export function generateAndWriteLocalToken(tokenPath: string): string {
  const token = crypto.randomBytes(32).toString('hex');
  const dir = path.dirname(tokenPath);

  if (process.platform === 'win32') {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tokenPath, `${token}\n`, { encoding: 'utf8' });
    const username = process.env.USERNAME;
    if (username) {
      try {
        spawnSync('icacls', [tokenPath, '/inheritance:r', '/grant:r', `${username}:(R,W)`], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } catch {
        // Best-effort ACL restriction on Windows
      }
    }
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod errors on virtual filesystems
    }
    fs.writeFileSync(tokenPath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tokenPath, 0o600);
    } catch {
      // Ignore chmod errors on virtual filesystems
    }
  }

  return token;
}

export function readLocalToken(explicitPath?: string): string | null {
  const tokenPath = resolveLocalTokenPath(explicitPath);
  try {
    if (!fs.existsSync(tokenPath)) return null;
    const raw = fs.readFileSync(tokenPath, 'utf8').trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export function verifyTokenConstantTime(candidate: string, expected: string): boolean {
  if (!candidate || !expected) return false;
  const candidateHash = crypto.createHash('sha256').update(candidate).digest();
  const expectedHash = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(candidateHash, expectedHash);
}
