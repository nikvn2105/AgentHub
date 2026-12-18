import React from 'react';
import { Pencil, Plus, Search, Trash2 } from 'lucide-react';
import type { Conversation } from '@agenthub/shared';

interface ConversationListProps {
  conversations: Conversation[];
  selectedId: string;
  onSelect: (id: string) => void;
  onCreate: () => Promise<void>;
  onSearch: () => void;
  onRename: (conversation: Conversation) => Promise<void>;
  onDelete: (conversation: Conversation) => Promise<void>;
}

const relativeTime = new Intl.RelativeTimeFormat('vi', { numeric: 'auto' });

export function formatRelativeTime(updatedAt: string): string {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(updatedAt)) / 60_000));
  if (minutes < 1) return 'Vừa xong';
  if (minutes < 60) return relativeTime.format(-minutes, 'minute');
  if (minutes < 1440) return relativeTime.format(-Math.floor(minutes / 60), 'hour');
  return relativeTime.format(-Math.floor(minutes / 1440), 'day');
}

export function ConversationList({ conversations, selectedId, onSelect, onCreate, onSearch, onRename, onDelete }: ConversationListProps) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">Cuộc trò chuyện</h2>
        <button type="button" onClick={() => void onCreate()} className="flex items-center gap-0.5 text-xs text-sky-400 hover:text-sky-300 max-md:min-h-11 max-md:px-2 focus-visible:outline-sky-400">
          <Plus className="h-3.5 w-3.5" /> Chat mới
        </button>
      </div>
      <button type="button" onClick={onSearch} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-slate-300 hover:bg-hub-card hover:text-slate-100 max-md:min-h-11 focus-visible:outline-sky-400">
        <Search aria-hidden="true" className="h-3.5 w-3.5" /> Tìm tin nhắn
      </button>
      <ul className="space-y-1">
        {conversations.map((conversation) => {
          const active = conversation.id === selectedId;
          return (
            <li key={conversation.id} className={`flex items-center gap-0.5 rounded-lg ${active ? 'bg-sky-500/15 text-sky-200' : 'text-slate-300 hover:bg-hub-card'}`}>
              <button
                type="button"
                aria-current={active ? 'true' : undefined}
                onClick={() => onSelect(conversation.id)}
                className="min-w-0 flex-1 px-2 py-1.5 text-left max-md:min-h-11 focus-visible:outline-sky-400"
              >
                <span className="block truncate text-xs font-medium" title={conversation.title}>{conversation.title}</span>
                <time className="block text-[10px] text-slate-400" dateTime={conversation.updatedAt}>{formatRelativeTime(conversation.updatedAt)}</time>
              </button>
              <button type="button" title="Đổi tên" aria-label={`Đổi tên ${conversation.title}`} onClick={() => void onRename(conversation)} className="rounded p-2 text-slate-400 hover:text-slate-100 max-md:grid max-md:size-11 max-md:place-items-center focus-visible:outline-sky-400">
                <Pencil className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title="Xóa cuộc trò chuyện"
                aria-label={`Xóa ${conversation.title}`}
                disabled={conversations.length <= 1}
                onClick={() => void onDelete(conversation)}
                className="rounded p-2 text-slate-400 hover:text-red-400 disabled:opacity-30 max-md:grid max-md:size-11 max-md:place-items-center focus-visible:outline-sky-400"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
