import { afterEach, describe, expect, it } from 'vitest';
import { createAgentHubServer, AgentHubServerContext } from '../src/server/app.js';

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
    expect(clear.leadMsg.content).toContain('làm mới phiên');
    expect(ctx.db.getKv('lead_session_id:codex-3')).toBeNull();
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
});
