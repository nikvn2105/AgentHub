import React, { useEffect, useState } from 'react';
import { Download, FileText, Film, Image as ImageIcon, Music, X } from 'lucide-react';
import { ChatAttachment } from '@agenthub/shared';
import { fetchAuthorizedMediaBlob } from '../api/client';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function downloadAttachment(att: ChatAttachment): Promise<void> {
  const blob = await fetchAuthorizedMediaBlob(att.url);
  const objUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objUrl;
  a.download = att.name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(objUrl), 1500);
}

const AttachmentItem: React.FC<{ attachment: ChatAttachment; isUser: boolean }> = ({
  attachment,
  isUser,
}) => {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [downloading, setDownloading] = useState(false);

  const shouldPreload =
    attachment.kind === 'image' || attachment.kind === 'video' || attachment.kind === 'audio';

  useEffect(() => {
    if (!shouldPreload) return;
    let cancelled = false;
    let createdUrl: string | null = null;
    void fetchAuthorizedMediaBlob(attachment.url)
      .then((blob) => {
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setBlobUrl(createdUrl);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Lỗi tải media');
      });
    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [attachment.url, shouldPreload]);

  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      await downloadAttachment(attachment);
    } finally {
      setDownloading(false);
    }
  };

  if (attachment.kind === 'image') {
    return (
      <>
        <div className="rounded-xl overflow-hidden border border-white/15 bg-black/40 max-w-[260px] sm:max-w-[320px]">
          {blobUrl ? (
            <button
              type="button"
              onClick={() => setLightboxOpen(true)}
              className="block w-full text-left"
              title="Bấm để xem ảnh lớn"
            >
              <img
                src={blobUrl}
                alt={attachment.name}
                className="w-full max-h-64 object-cover block"
              />
            </button>
          ) : (
            <div className="h-28 px-4 flex items-center justify-center gap-2 text-xs text-slate-300">
              <ImageIcon className="w-4 h-4 shrink-0" />
              <span className="truncate">{error || `Đang tải ${attachment.name}...`}</span>
            </div>
          )}
          <div className="px-2.5 py-1 flex items-center justify-between gap-2 bg-black/55 text-[10px] text-slate-200">
            <span className="truncate">
              {attachment.name} ({formatBytes(attachment.size)})
            </span>
            <button
              type="button"
              onClick={() => void handleDownload()}
              className="inline-flex items-center gap-1 text-blue-300 hover:text-white shrink-0"
              title="Tải ảnh về máy"
            >
              <Download className="w-3 h-3" />
              {downloading ? '...' : 'Tải'}
            </button>
          </div>
        </div>

        {lightboxOpen && blobUrl && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={attachment.name}
            className="fixed inset-0 z-50 bg-black/90 flex flex-col items-center justify-center p-4"
            onClick={() => setLightboxOpen(false)}
          >
            <div className="flex items-center justify-between w-full max-w-4xl mb-2 text-xs text-slate-200">
              <span className="truncate font-medium">{attachment.name}</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleDownload();
                  }}
                  className="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-500 text-white inline-flex items-center gap-1"
                >
                  <Download className="w-3.5 h-3.5" /> Tải xuống
                </button>
                <button
                  type="button"
                  onClick={() => setLightboxOpen(false)}
                  className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-white"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
            <img
              src={blobUrl}
              alt={attachment.name}
              className="max-h-[82vh] max-w-full rounded-xl object-contain"
              onClick={(e) => e.stopPropagation()}
            />
          </div>
        )}
      </>
    );
  }

  if (attachment.kind === 'video') {
    return (
      <div className="rounded-xl overflow-hidden border border-white/15 bg-black/50 max-w-[300px] sm:max-w-[360px]">
        {blobUrl ? (
          <video src={blobUrl} controls playsInline className="w-full max-h-64 block" />
        ) : (
          <div className="h-24 px-4 flex items-center justify-center gap-2 text-xs text-slate-300">
            <Film className="w-4 h-4 shrink-0" />
            <span className="truncate">{error || `Đang tải video ${attachment.name}...`}</span>
          </div>
        )}
        <div className="px-2.5 py-1 flex items-center justify-between gap-2 bg-black/55 text-[10px] text-slate-200">
          <span className="truncate">
            {attachment.name} ({formatBytes(attachment.size)})
          </span>
          <button
            type="button"
            onClick={() => void handleDownload()}
            className="inline-flex items-center gap-1 text-blue-300 hover:text-white shrink-0"
          >
            <Download className="w-3 h-3" /> Tải
          </button>
        </div>
      </div>
    );
  }

  if (attachment.kind === 'audio') {
    return (
      <div className="rounded-xl border border-white/15 bg-black/40 p-2.5 space-y-1.5 max-w-[300px]">
        <div className="flex items-center justify-between gap-2 text-[11px] text-slate-200">
          <span className="inline-flex items-center gap-1.5 truncate">
            <Music className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
            <span className="truncate">{attachment.name}</span>
          </span>
          <button
            type="button"
            onClick={() => void handleDownload()}
            className="text-blue-300 hover:text-white shrink-0"
            title="Tải âm thanh"
          >
            <Download className="w-3.5 h-3.5" />
          </button>
        </div>
        {blobUrl ? (
          <audio src={blobUrl} controls className="w-full h-8" />
        ) : (
          <div className="text-[10px] text-slate-400">{error || 'Đang tải âm thanh...'}</div>
        )}
      </div>
    );
  }

  return (
    <div
      className={`rounded-xl border px-3 py-2 flex items-center justify-between gap-2.5 max-w-[300px] ${
        isUser
          ? 'bg-blue-700/60 border-blue-400/40 text-white'
          : 'bg-hub-bg/85 border-hub-border text-slate-100'
      }`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <FileText className="w-4 h-4 text-sky-300 shrink-0" />
        <div className="min-w-0">
          <div className="text-xs font-medium truncate" title={attachment.name}>
            {attachment.name}
          </div>
          <div className="text-[10px] opacity-75">{formatBytes(attachment.size)}</div>
        </div>
      </div>
      <button
        type="button"
        onClick={() => void handleDownload()}
        disabled={downloading}
        className={`px-2 py-1 rounded-lg text-[11px] font-medium inline-flex items-center gap-1 shrink-0 ${
          isUser
            ? 'bg-white/15 hover:bg-white/25 text-white'
            : 'bg-blue-600/20 hover:bg-blue-600/35 border border-blue-500/40 text-blue-200'
        }`}
      >
        <Download className="w-3 h-3" /> {downloading ? '...' : 'Tải'}
      </button>
    </div>
  );
};

export const ChatMediaList: React.FC<{
  attachments?: ChatAttachment[];
  isUser: boolean;
}> = ({ attachments, isUser }) => {
  if (!attachments || attachments.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2 pt-0.5">
      {attachments.map((att) => (
        <AttachmentItem key={att.id} attachment={att} isUser={isUser} />
      ))}
    </div>
  );
};
