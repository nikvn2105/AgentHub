import http from 'node:http';
import { NextFunction, Request, Response } from 'express';
import { HubSettings } from '@agenthub/shared';

function parsePublicUrl(publicUrl?: string): URL | null {
  if (!publicUrl || !publicUrl.trim()) return null;
  try {
    const parsed = new URL(publicUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function resolveRequestPort(req: http.IncomingMessage, fallbackPort: number): number {
  const localPort = req.socket?.localPort;
  if (typeof localPort === 'number' && localPort > 0) {
    return localPort;
  }
  return fallbackPort;
}

export function getAllowedOrigins(port: number, publicUrl?: string): Set<string> {
  const origins = new Set<string>([
    'http://tauri.localhost',
    'https://tauri.localhost',
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    `http://[::1]:${port}`,
  ]);

  if (port === 80) {
    origins.add('http://127.0.0.1');
    origins.add('http://localhost');
    origins.add('http://[::1]');
  } else if (port === 443) {
    origins.add('https://127.0.0.1');
    origins.add('https://localhost');
    origins.add('https://[::1]');
  }

  const parsedPublic = parsePublicUrl(publicUrl);
  if (parsedPublic) {
    origins.add(parsedPublic.origin.toLowerCase());
  }

  return origins;
}

export function isAllowedOrigin(origin: string, port: number, publicUrl?: string): boolean {
  let normalized: string;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    normalized = parsed.origin.toLowerCase();
  } catch {
    return false;
  }
  return getAllowedOrigins(port, publicUrl).has(normalized);
}

export function getAllowedHosts(port: number, publicUrl?: string): Set<string> {
  const hosts = new Set<string>([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ]);

  if (port === 80 || port === 443) {
    hosts.add('127.0.0.1');
    hosts.add('localhost');
    hosts.add('[::1]');
  }

  const parsedPublic = parsePublicUrl(publicUrl);
  if (parsedPublic) {
    hosts.add(parsedPublic.host.toLowerCase());
    if (!parsedPublic.port) {
      hosts.add(parsedPublic.hostname.toLowerCase());
      const defaultPort = parsedPublic.protocol === 'https:' ? '443' : '80';
      hosts.add(`${parsedPublic.hostname.toLowerCase()}:${defaultPort}`);
    }
  }

  return hosts;
}

export function isAllowedHost(
  hostHeader: string | undefined,
  port: number,
  publicUrl?: string,
): boolean {
  if (!hostHeader || !hostHeader.trim()) return false;
  const normalized = hostHeader.trim().toLowerCase();
  return getAllowedHosts(port, publicUrl).has(normalized);
}

export function createHostAndOriginMiddleware(
  getSettings: () => Pick<HubSettings, 'remotePort' | 'remotePublicUrl'>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const settings = getSettings();
    const activePort = resolveRequestPort(req, settings.remotePort);

    // 1. Anti-DNS-rebinding Host header validation
    if (!isAllowedHost(req.headers.host, activePort, settings.remotePublicUrl)) {
      res.status(403).json({
        error: 'Host header không hợp lệ (bảo vệ chống DNS rebinding).',
      });
      return;
    }

    // 2. Origin allowlist validation (requests without Origin pass here and still require Host + Bearer auth)
    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string' && originHeader.length > 0) {
      if (!isAllowedOrigin(originHeader, activePort, settings.remotePublicUrl)) {
        res.status(403).json({
          error: 'Origin không nằm trong danh sách cho phép.',
        });
        return;
      }

      res.setHeader('Access-Control-Allow-Origin', originHeader);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Shell-Token');

      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    } else if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  };
}
