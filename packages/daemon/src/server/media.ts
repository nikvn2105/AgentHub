import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ChatAttachment, ChatAttachmentKind } from '@agenthub/shared';

export const MAX_MEDIA_BYTES = 50 * 1024 * 1024; // 50 MB

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4v': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json',
  '.csv': 'text/csv; charset=utf-8',
  '.zip': 'application/zip',
  '.ipa': 'application/octet-stream',
  '.apk': 'application/vnd.android.package-archive',
};

const INLINE_SAFE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/ogg',
  'audio/flac',
  'application/pdf',
]);

interface StoredMediaMeta {
  attachment: ChatAttachment;
  storedFileName: string;
}

function sanitizeFileName(raw: string): string {
  const base = path.basename(raw || 'file').replace(/[\r\n\t\0<>:"/\\|?*]+/g, '_').trim();
  const safe = base.slice(0, 140) || 'file';
  return safe;
}

function detectMimeType(fileName: string, providedMime?: string): string {
  const cleanProvided = (providedMime ?? '').split(';')[0].trim().toLowerCase();
  const ext = path.extname(fileName).toLowerCase();
  if (cleanProvided && cleanProvided !== 'application/octet-stream') {
    return cleanProvided;
  }
  if (ext && EXT_TO_MIME[ext]) {
    return EXT_TO_MIME[ext];
  }
  return cleanProvided || 'application/octet-stream';
}

export function classifyAttachmentKind(mimeType: string, fileName: string): ChatAttachmentKind {
  const m = mimeType.toLowerCase();
  const ext = path.extname(fileName).toLowerCase();
  if (m.startsWith('image/') && m !== 'image/svg+xml') return 'image';
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'].includes(ext)) return 'image';
  if (m.startsWith('video/') || ['.mp4', '.mov', '.webm', '.m4v'].includes(ext)) return 'video';
  if (m.startsWith('audio/') || ['.mp3', '.m4a', '.wav', '.ogg', '.flac'].includes(ext)) return 'audio';
  return 'file';
}

export function isInlineSafeMime(mimeType: string): boolean {
  const base = mimeType.split(';')[0].trim().toLowerCase();
  return INLINE_SAFE_MIMES.has(base);
}

export class MediaStore {
  constructor(private readonly mediaDir: string) {
    fs.mkdirSync(mediaDir, { recursive: true });
  }

  getMediaDir(): string {
    return this.mediaDir;
  }

  saveBuffer(
    rawName: string,
    providedMime: string | undefined,
    data: Buffer,
  ): { attachment: ChatAttachment; localPath: string } {
    if (!Buffer.isBuffer(data) || data.length === 0) {
      throw new Error('Tệp tải lên rỗng.');
    }
    if (data.length > MAX_MEDIA_BYTES) {
      throw new Error(`Tệp vượt quá giới hạn tối đa ${Math.round(MAX_MEDIA_BYTES / (1024 * 1024))} MB.`);
    }

    const name = sanitizeFileName(rawName);
    const mimeType = detectMimeType(name, providedMime);
    const kind = classifyAttachmentKind(mimeType, name);
    const extRaw = path.extname(name).toLowerCase();
    const safeExt = /^\.[a-z0-9]{1,10}$/.test(extRaw) ? extRaw : '';
    const id = `med_${crypto.randomBytes(8).toString('hex')}`;
    const storedFileName = `${id}${safeExt}`;
    const localPath = path.join(this.mediaDir, storedFileName);

    fs.writeFileSync(localPath, data);
    const attachment: ChatAttachment = {
      id,
      name,
      mimeType,
      size: data.length,
      kind,
      url: `/api/media/${id}`,
    };
    const meta: StoredMediaMeta = { attachment, storedFileName };
    fs.writeFileSync(path.join(this.mediaDir, `${id}.meta.json`), JSON.stringify(meta), 'utf8');
    return { attachment, localPath };
  }

  importFromLocalFile(
    sourcePath: string,
    customName?: string,
  ): { attachment: ChatAttachment; localPath: string } {
    const resolved = path.resolve(sourcePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Không tìm thấy tệp: ${resolved}`);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`Đường dẫn không phải tệp thường: ${resolved}`);
    }
    if (stat.size === 0) {
      throw new Error(`Tệp rỗng (0 byte): ${resolved}`);
    }
    if (stat.size > MAX_MEDIA_BYTES) {
      throw new Error(`Tệp quá lớn (${Math.round(stat.size / (1024 * 1024))} MB > ${Math.round(MAX_MEDIA_BYTES / (1024 * 1024))} MB).`);
    }
    const data = fs.readFileSync(resolved);
    const name = customName?.trim() || path.basename(resolved);
    return this.saveBuffer(name, undefined, data);
  }

  getMedia(id: string): { attachment: ChatAttachment; localPath: string; inlineSafe: boolean } | null {
    if (!/^med_[a-f0-9]{12,32}$/.test(id)) return null;
    const metaPath = path.join(this.mediaDir, `${id}.meta.json`);
    if (!fs.existsSync(metaPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as StoredMediaMeta;
      const localPath = path.join(this.mediaDir, path.basename(parsed.storedFileName));
      if (!fs.existsSync(localPath)) return null;
      return {
        attachment: parsed.attachment,
        localPath,
        inlineSafe: isInlineSafeMime(parsed.attachment.mimeType),
      };
    } catch {
      return null;
    }
  }
}
