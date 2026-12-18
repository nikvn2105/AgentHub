import React from 'react';
import { MessageSquare, MessagesSquare, ListTodo, Gauge, ShieldCheck } from 'lucide-react';

export type MobileTab = 'chat' | 'conversations' | 'tasks' | 'quota' | 'approvals';

interface MobileNavProps {
  activeTab: MobileTab;
  pendingApprovalCount: number;
  activeTaskCount?: number;
  onSelect: (tab: MobileTab) => void;
}

export const MobileNav: React.FC<MobileNavProps> = ({
  activeTab,
  pendingApprovalCount,
  activeTaskCount = 0,
  onSelect,
}) => {
  const items: Array<{ id: MobileTab; label: string; icon: React.ReactNode; badge?: number; badgeCls?: string }> = [
    { id: 'chat', label: 'Chat', icon: <MessageSquare className="w-5 h-5" /> },
    { id: 'conversations', label: 'Hội thoại', icon: <MessagesSquare className="w-5 h-5" /> },
    {
      id: 'tasks',
      label: 'Tasks',
      icon: <ListTodo className="w-5 h-5" />,
      badge: activeTaskCount,
      badgeCls: 'bg-sky-500 text-white',
    },
    { id: 'quota', label: 'Quota', icon: <Gauge className="w-5 h-5" /> },
    {
      id: 'approvals',
      label: 'Duyệt',
      icon: <ShieldCheck className="w-5 h-5" />,
      badge: pendingApprovalCount,
      badgeCls: 'bg-amber-500 text-black',
    },
  ];

  return (
    <nav className="md:hidden border-t border-hub-border bg-hub-panel grid grid-cols-5 pb-[max(0.25rem,env(safe-area-inset-bottom))] shrink-0">
      {items.map((item) => {
        const active = activeTab === item.id;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelect(item.id)}
            className={`relative py-2 flex flex-col items-center gap-0.5 text-[11px] font-medium transition ${
              active ? 'text-sky-400' : 'text-zinc-400'
            }`}
          >
            <div className="relative">
              {item.icon}
              {item.badge !== undefined && item.badge > 0 && (
                <span
                  className={`absolute -top-1.5 -right-2.5 min-w-[16px] h-4 px-1 rounded-full text-[10px] font-bold flex items-center justify-center ${
                    item.badgeCls ?? 'bg-amber-500 text-black'
                  }`}
                >
                  {item.badge}
                </span>
              )}
            </div>
            <span>{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
};
