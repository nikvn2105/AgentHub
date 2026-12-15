import React from 'react';
import { MessageSquare, ListTodo, Gauge, ShieldCheck } from 'lucide-react';

export type MobileTab = 'chat' | 'tasks' | 'quota' | 'approvals';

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
    { id: 'tasks', label: 'Tasks', icon: <ListTodo className="w-5 h-5" /> },
    { id: 'quota', label: 'Quota', icon: <Gauge className="w-5 h-5" /> },
    {
      id: 'approvals',
      label: 'Duyệt',
      icon: <ShieldCheck className="w-5 h-5" />,
      badge: pendingApprovalCount,
    },
  ];

  return (
    <nav className="md:hidden border-t border-hub-border bg-hub-panel/95 backdrop-blur grid grid-cols-4 pb-[env(safe-area-inset-bottom)] shrink-0">
      {items.map((item) => {
        const active = activeTab === item.id;
        return (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelect(item.id)}
            className={`relative py-2.5 flex flex-col items-center gap-0.5 text-[11px] font-medium transition ${
              active ? 'text-blue-400' : 'text-slate-400'
            }`}
          >
            <div className="relative">
              {item.icon}
              {item.badge !== undefined && item.badge > 0 && (
                <span className="absolute -top-1.5 -right-2.5 min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-black text-[10px] font-bold flex items-center justify-center">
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
