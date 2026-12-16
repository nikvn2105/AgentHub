import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAgentHubServer, AgentHubServerContext } from '../src/server/app.js';
import {
  buildSkillsPromptSection,
  extractExplicitSkills,
  listSharedSkillCatalog,
} from '../src/agents/skills-sync.js';

describe('Chat Slash Commands', () => {
  let ctx: AgentHubServerContext | undefined;

  afterEach(async () => {
    await ctx?.close();
    ctx = undefined;
  });

  it('handles instant slash commands (/help, /quota, /status, /pc, /mode, /lead, /exec, /clear) with zero AI CLI spawns', async () => {
    ctx = await createAgentHubServer({ dbPath: null, startWatcher: false });

    const help = await ctx.orchestrator.handleLeadChat('/help');
    expect(help.leadMsg.content).toContain('/quota');
    expect(help.leadMsg.content).toContain('/pc');

    const pc = await ctx.orchestrator.handleLeadChat('/pc');
    expect(pc.leadMsg.content).toContain('CPU');
    expect(pc.leadMsg.content).toContain('RAM');

    const quota = await ctx.orchestrator.handleLeadChat('/quota');
    expect(quota.leadMsg.content).toContain('Quota');

    const status = await ctx.orchestrator.handleLeadChat('/status');
    expect(status.leadMsg.content).toContain('Trạng thái hệ thống');

    const mode = await ctx.orchestrator.handleLeadChat('/mode autonomous');
    expect(mode.leadMsg.content).toContain('autonomous');
    expect(ctx.db.getSettings().autonomyMode).toBe('autonomous');

    const lead = await ctx.orchestrator.handleLeadChat('/lead codex-3');
    expect(lead.leadMsg.content).toContain('codex-3');
    expect(ctx.db.getSettings().leadAgentId).toBe('codex-3');

    const exec = await ctx.orchestrator.handleLeadChat('/exec claude');
    expect(exec.leadMsg.content).toContain('claude');
    expect(ctx.db.getSettings().executorTarget).toBe('claude');

    ctx.db.setKv('lead_session_id:codex-3', 'old-session-id');
    const clear = await ctx.orchestrator.handleLeadChat('/clear');
    expect(clear.leadMsg.content).toContain('xóa sạch lịch sử chat');
    expect(ctx.db.getKv('lead_session_id:codex-3')).toBeNull();
    expect(ctx.db.listChatMessages(50).length).toBe(1);
  });

  it('blocks /admin on from remote without Shell PIN unlock, and allows with admin scope', async () => {
    ctx = await createAgentHubServer({ dbPath: null, startWatcher: false });

    const blocked = await ctx.orchestrator.handleLeadChat('/admin on', {
      actor: 'iPhone',
      scope: 'remote',
      deviceId: 'dev-1',
      hasShellPin: true,
      hasShellUnlock: false,
    });
    expect(blocked.leadMsg.content).toContain('Từ chối');
    expect(ctx.db.getSettings().agentAdminMode).toBeFalsy();

    const allowed = await ctx.orchestrator.handleLeadChat('/admin on', {
      actor: 'local-admin',
      scope: 'admin',
      deviceId: null,
      hasShellPin: true,
      hasShellUnlock: true,
    });
    expect(allowed.leadMsg.content).toContain('ĐÃ BẬT CHẾ ĐỘ ADMIN');
    expect(ctx.db.getSettings().agentAdminMode).toBe(true);

    const off = await ctx.orchestrator.handleLeadChat('/admin off');
    expect(off.leadMsg.content).toContain('TẮT');
    expect(ctx.db.getSettings().agentAdminMode).toBe(false);
  });

  it('embeds always-on skills (ponytail:full) + explicit skill bodies + compact catalog and supports /skills pin/unpin', async () => {
    const tmpSkills = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-skills-'));
    const prevEnv = process.env.AGENTHUB_SHARED_SKILLS_DIR;
    process.env.AGENTHUB_SHARED_SKILLS_DIR = tmpSkills;
    try {
      fs.mkdirSync(path.join(tmpSkills, 'ponytail'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpSkills, 'ponytail', 'SKILL.md'),
        '---\nname: ponytail\ndescription: Smallest change mode.\n---\n# Ponytail Rules\nKeep diffs minimal.',
        'utf8',
      );
      fs.mkdirSync(path.join(tmpSkills, 'agent-desktop'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpSkills, 'agent-desktop', 'SKILL.md'),
        '---\nname: agent-desktop\ndescription: Operate Windows desktop UI.\n---\n# Desktop Rules\nInspect UI tree.',
        'utf8',
      );

      listSharedSkillCatalog(true);
      const section = buildSkillsPromptSection(['ponytail:full'], []);
      expect(section).toContain('SKILL ĐANG BẬT: ponytail — BẮT BUỘC ÁP DỤNG MỨC: FULL');
      expect(section).toContain('Keep diffs minimal.');
      expect(section).toContain('agent-desktop');

      expect(extractExplicitSkills('/agent-desktop mở chrome')).toEqual(['agent-desktop']);

      ctx = await createAgentHubServer({ dbPath: null, startWatcher: false });
      expect(ctx.db.getSettings().alwaysOnSkills).toEqual(['ponytail:full']);

      const pinned = await ctx.orchestrator.handleLeadChat('/skills pin agent-desktop');
      expect(pinned.leadMsg.content).toContain('agent-desktop');
      expect(ctx.db.getSettings().alwaysOnSkills).toContain('agent-desktop');

      const unpinned = await ctx.orchestrator.handleLeadChat('/skills unpin agent-desktop');
      expect(unpinned.leadMsg.content).toContain('Đã gỡ');
      expect(ctx.db.getSettings().alwaysOnSkills).toEqual(['ponytail:full']);
    } finally {
      if (prevEnv === undefined) delete process.env.AGENTHUB_SHARED_SKILLS_DIR;
      else process.env.AGENTHUB_SHARED_SKILLS_DIR = prevEnv;
      listSharedSkillCatalog(true);
      fs.rmSync(tmpSkills, { recursive: true, force: true });
    }
  });
});
