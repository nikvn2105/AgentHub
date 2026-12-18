import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import type { ChatSearchMatch } from '@agenthub/shared';
import { apiRequest } from '../api/client';

interface ChatSearchDialogProps {
  onClose: () => void;
  onSelect: (match: ChatSearchMatch) => void;
}

export function ChatSearchDialog({ onClose, onSelect }: ChatSearchDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [input, setInput] = useState('');
  const [response, setResponse] = useState<{ query: string; matches: ChatSearchMatch[]; error?: boolean }>();
  const query = input.trim();
  const current = response?.query === query ? response : undefined;
  const matches = current?.matches ?? [];

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    const previousFocus = document.activeElement;
    dialog.showModal();
    inputRef.current?.focus();
    return () => {
      dialog.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ q: query, limit: '30' });
      void apiRequest<{ matches: ChatSearchMatch[] }>(`/api/chat/search?${params}`, {
        signal: controller.signal,
      }).then(({ matches }) => {
        if (!controller.signal.aborted) setResponse({ query, matches });
      }).catch(() => {
        if (!controller.signal.aborted) setResponse({ query, matches: [], error: true });
      });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  const highlight = query && new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'giu');

  return (
    <dialog
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="chat-search-label"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          if (!event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) onClose();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-lg max-h-[80dvh] overflow-hidden rounded-xl border border-hub-border bg-hub-panel p-0 text-slate-100 shadow-xl backdrop:bg-black/60"
    >
      <form onSubmit={(event) => {
        event.preventDefault();
        if (matches[0]) onSelect(matches[0]);
      }}>
        <label id="chat-search-label" htmlFor="chat-search-input" className="sr-only">Tìm tin nhắn</label>
        <div className="flex items-center gap-2 border-b border-hub-border px-3 py-2">
          <Search aria-hidden="true" className="h-4 w-4 shrink-0 text-slate-400" />
          <input
            id="chat-search-input"
            ref={inputRef}
            type="search"
            value={input}
            maxLength={200}
            autoComplete="off"
            onChange={(event) => setInput(event.target.value)}
            placeholder="Tìm tin nhắn trong mọi cuộc trò chuyện"
            className="min-w-0 flex-1 rounded bg-hub-bg px-2 py-1.5 text-sm focus-visible:outline focus-visible:outline-sky-400"
          />
          <button type="button" aria-label="Đóng tìm kiếm" onClick={onClose} className="rounded p-2 text-slate-400 hover:bg-hub-card hover:text-white">
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>
        {query && (
          <div className="max-h-[min(60dvh,28rem)] overflow-y-auto p-2">
            <p role="status" className={matches.length ? 'sr-only' : 'px-2 py-2 text-sm text-slate-400'}>
              {!current ? 'Đang tìm…' : current.error ? 'Không thể tìm tin nhắn.' :
                matches.length ? `${matches.length} kết quả` : 'Không tìm thấy tin nhắn.'}
            </p>
            <ul>
              {matches.map((match) => (
                <li key={match.messageId}>
                  <button
                    type="button"
                    onClick={() => onSelect(match)}
                    className="block w-full rounded-lg px-3 py-2 text-left hover:bg-hub-card focus-visible:bg-hub-card focus-visible:outline focus-visible:outline-sky-400"
                  >
                    <span className="block truncate text-xs font-semibold text-sky-300">{match.conversationTitle}</span>
                    <span className="mt-0.5 block whitespace-pre-wrap break-words text-sm text-slate-200">
                      {highlight ? match.snippet.split(highlight).map((part, index) =>
                        index % 2 ? <mark key={index} className="rounded bg-amber-400/25 text-amber-100">{part}</mark> : part,
                      ) : match.snippet}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </form>
    </dialog>
  );
}
