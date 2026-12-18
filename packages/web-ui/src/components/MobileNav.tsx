import React from 'react';
import { MessageSquare, GitCompare, Gauge } from 'lucide-react';

export type MobileTab = 'chat' | 'diff' | 'quota';

interface MobileNavProps {
  activeTab: MobileTab;
  pendingApprovalCount: number;
  onSelect: (tab: MobileTab) => void;
}

export const MobileNav: React.FC<MobileNavProps> = ({
  activeTab,
  pendingApprovalCount,
  onSelect,
}) => {
  const items: Array<{ id: MobileTab; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: 'chat', label: 'Chat', icon: <MessageSquare className="w-5 h-5" /> },
    { id: 'diff', label: 'Diff', icon: <GitCompare className="w-5 h-5" />, badge: pendingApprovalCount },
    { id: 'quota', label: 'Quota', icon: <Gauge className="w-5 h-5" /> },
  ];

  return (
    <nav aria-label="Điều hướng chính" className="md:hidden border-t border-hub-border bg-hub-panel grid grid-cols-3 pb-[max(0.25rem,env(safe-area-inset-bottom))] shrink-0">
      {items.map((item) => {
        const active = activeTab === item.id;
        const badge = item.badge ?? 0;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelect(item.id)}
            aria-current={active ? 'page' : undefined}
            aria-label={badge > 0 ? `${item.label}, ${badge} yêu cầu chờ duyệt` : item.label}
            className={`relative min-h-11 py-2 flex flex-col items-center gap-0.5 text-[11px] font-medium transition focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-sky-400 ${
              active ? 'text-sky-400' : 'text-zinc-400'
            }`}
          >
            <span className="relative" aria-hidden="true">
              {item.icon}
              {badge > 0 && (
                <span className="absolute -top-1.5 -right-2.5 min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-black text-[10px] font-bold flex items-center justify-center">
                  {badge}
                </span>
              )}
            </span>
            <span>{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
};
