import React, { useState } from 'react';
import { Plus } from 'lucide-react';
import { HubSettings } from '@agenthub/shared';

interface ProjectSwitcherProps {
  settings: HubSettings;
  onSelectProject: (id: string) => void;
  onUpdateSettings: (patch: Partial<HubSettings>) => Promise<void>;
}

export function ProjectSwitcher({ settings, onSelectProject, onUpdateSettings }: ProjectSwitcherProps) {
  const [addingRepo, setAddingRepo] = useState(false);
  const [repoName, setRepoName] = useState('');
  const [repoPath, setRepoPath] = useState('');

  const handleAddRepo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repoPath.trim()) return;
    const id = `repo_${Date.now()}`;
    const name = repoName.trim() || repoPath.trim().split(/[\\/]/).pop() || 'Repository';
    const nextRepos = [
      ...settings.repos,
      { id, name, path: repoPath.trim(), defaultBranch: 'main' },
    ];
    await onUpdateSettings({ repos: nextRepos, activeRepoId: id });
    setRepoName('');
    setRepoPath('');
    setAddingRepo(false);
  };

  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={() => setAddingRepo((open) => !open)}
        aria-expanded={addingRepo}
        className="flex min-h-11 items-center gap-1 rounded-lg px-2 text-sm text-sky-400 hover:bg-hub-card focus-visible:outline-sky-400"
      >
        <Plus aria-hidden="true" className="size-4" /> Thêm repo
      </button>
      {addingRepo && (
        <form
          onSubmit={handleAddRepo}
          className="p-2.5 rounded-lg bg-hub-card border border-hub-border space-y-2"
        >
          <input
            aria-label="Tên dự án"
            value={repoName}
            onChange={(e) => setRepoName(e.target.value)}
            placeholder="Tên dự án (VD: XCity)"
            className="min-h-11 w-full rounded bg-hub-bg border border-hub-border px-2 py-1 text-xs text-slate-100"
          />
          <input
            aria-label="Đường dẫn tuyệt đối của repo"
            value={repoPath}
            onChange={(e) => setRepoPath(e.target.value)}
            placeholder="Đường dẫn tuyệt đối (VD: D:\Projects\App)"
            className="min-h-11 w-full rounded bg-hub-bg border border-hub-border px-2 py-1 text-xs text-slate-100"
            required
          />
          <button
            type="submit"
            className="min-h-11 w-full rounded bg-blue-600 hover:bg-blue-500 py-1 text-xs font-medium text-white"
          >
            Lưu Repo
          </button>
        </form>
      )}

      <div className="space-y-1">
        {settings.repos.length === 0 ? (
          <p className="text-xs text-slate-500 italic px-1">
            Chưa thêm repo nào (mặc định thư mục daemon).
          </p>
        ) : (
          settings.repos.map((r) => {
            const active = settings.activeRepoId === r.id;
            return (
              <button
                key={r.id}
                type="button"
                aria-current={active ? 'true' : undefined}
                onClick={() => onSelectProject(r.id)}
                className={`min-h-11 w-full text-left px-2.5 py-1.5 focus-visible:outline-sky-400 rounded-lg text-xs border transition ${
                  active
                    ? 'bg-blue-600/20 border-blue-500/40 text-blue-200'
                    : 'bg-hub-card/40 border-transparent text-slate-300 hover:bg-hub-card'
                }`}
              >
                <div className="font-medium truncate">{r.name}</div>
                <div className="text-[10px] text-slate-400 truncate">{r.path}</div>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
