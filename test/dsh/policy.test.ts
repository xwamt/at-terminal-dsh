import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain-JS host modules
import { TOOL_POLICY, RISK_CATEGORIES, classify, commandSignature, createGuard, createPreExecute, readPreExecuteContext, readPreExecuteDecision, recordDecision } from '../../dsh/policy.js';
// @ts-expect-error plain-JS host module
import { createTools } from '../../dsh/tools.js';
import { isSensitiveRemotePath } from '../../src/agent/remoteWritePolicy';

const guard = createGuard({ isSensitiveRemotePath });

describe('the coverage table', () => {
  it('classifies exactly the tools createTools() registers — both directions', () => {
    const registered = createTools({ version: '0.0.0' }).map((tool: { name: string }) => tool.name);
    expect(Object.keys(TOOL_POLICY).sort()).toEqual([...registered].sort());
  });

  it('only uses declared risk categories', () => {
    for (const [name, entry] of Object.entries(TOOL_POLICY)) {
      expect({ name, risk: (entry as { risk: string }).risk, ok: RISK_CATEGORIES.includes((entry as { risk: string }).risk) }).toEqual({
        name,
        risk: (entry as { risk: string }).risk,
        ok: true
      });
    }
  });

  it('ignores tools that are not ours, and unregistered names in our namespace', () => {
    expect(classify('read_file')).toBeUndefined();
    expect(classify('at_terminal_nope')).toBeUndefined();
    expect(classify(undefined)).toBeUndefined();
    expect(classify('at_terminal_ping')).toMatchObject({ risk: 'read' });
  });

  it('classifies remote edit as a write, so the same authorizer owns its prompt', () => {
    // An edit replaces remote bytes exactly like a write; classifying it as `read` would
    // bypass SftpWriteAuthorizer entirely and make the tool the one unguarded mutation.
    expect(classify('at_terminal_sftp_edit_file')).toEqual({ risk: 'write-remote' });
  });

  it('marks exactly the seven stateless read tools parallel, and nothing else', () => {
    const parallelReadTools = [
      'at_terminal_ping',
      'at_terminal_list_ssh_servers',
      'at_terminal_get_terminal_context',
      'at_terminal_sftp_list_directory',
      'at_terminal_sftp_stat_path',
      'at_terminal_sftp_read_file',
      'at_terminal_get_hardware_metrics'
    ];
    const tools = createTools({ version: '0.0.0' }) as Array<{
      name: string;
      isConcurrencySafe?: (args: unknown) => boolean;
    }>;

    for (const [name, entry] of Object.entries(TOOL_POLICY)) {
      const declared = (entry as { parallel?: boolean }).parallel === true;
      expect({ name, declared }).toEqual({ name, declared: parallelReadTools.includes(name) });
    }
    for (const tool of tools) {
      const declared = (TOOL_POLICY as Record<string, { parallel?: boolean }>)[tool.name]?.parallel === true;
      // `executionMode()` only opts in on an exact `true`; a function that returns anything
      // else is still exclusive. Presence and the policy row are checked together so the
      // two cannot drift.
      expect({ name: tool.name, hasFn: typeof tool.isConcurrencySafe === 'function' }).toEqual({
        name: tool.name,
        hasFn: declared
      });
      if (declared) {
        expect(tool.isConcurrencySafe?.({})).toBe(true);
      }
    }
  });
});

describe('the guard', () => {
  it('refuses to be built without the sensitive-path predicate', () => {
    // A guard is the one stage nobody can overrule; one that guessed at sensitivity would
    // refuse the wrong paths and, worse, look like it had checked.
    expect(() => createGuard({})).toThrow(TypeError);
  });

  it('lets ordinary reads and writes through', () => {
    expect(guard({ name: 'at_terminal_sftp_read_file', arguments: { path: '/etc/passwd' } })).toBeUndefined();
    expect(guard({ name: 'at_terminal_sftp_write_file', arguments: { path: '/etc/hosts' } })).toBeUndefined();
    expect(guard({ name: 'at_terminal_sftp_delete', arguments: { path: '/srv/app/old.log' } })).toBeUndefined();
  });

  it('refuses a delete of a sensitive path with a structured, auditable denial', () => {
    for (const path of ['/etc/cron.d/backup', '/home/deploy/.ssh/authorized_keys', '/etc/systemd/system/x.service']) {
      const denial = guard({ name: 'at_terminal_sftp_delete', arguments: { path } }) as {
        reason: string;
        info: { name: string; code: string };
      };
      // The host's `ToolGuard` accepts `{reason, info}`; the code is what the audit trail
      // records instead of a generic `runtime_error`.
      expect(denial.reason).toContain('sensitive system path');
      expect(denial.reason).toContain('at_terminal_run_remote_command');
      expect(denial.info).toEqual({ name: 'AtTerminalPolicyError', code: 'sensitive_path_denied' });
    }
  });

  it('refuses an unclassified AT Terminal tool with a structured denial', () => {
    // Fail closed: registering a tool and forgetting the row is how an unguarded entry point
    // would appear, and a guard that shrugged would be the wrong default.
    const denial = guard({ name: 'at_terminal_sftp_copy', arguments: {} }) as {
      reason: string;
      info: { name: string; code: string };
    };
    expect(denial.reason).toContain('no row in dsh/policy.js');
    expect(denial.info).toEqual({ name: 'AtTerminalPolicyError', code: 'unclassified_tool_denied' });
  });

  it('does not throw on missing or non-string arguments', () => {
    expect(guard({ name: 'at_terminal_sftp_delete' })).toBeUndefined();
    expect(guard({ name: 'at_terminal_sftp_delete', arguments: { path: 42 } })).toBeUndefined();
    expect(guard({})).toBeUndefined();
  });
});

describe('the pre-execute stage', () => {
  const copy = { reason: 'Remote command requires confirmation: uptime', displayReason: 'THE DIALOG' };

  function stage(overrides: Partial<{ authorize: (input: unknown) => Promise<unknown> }> = {}) {
    const authorize = vi.fn(
      overrides.authorize ??
        (async () => ({
          serverLabel: 'Production',
          host: 'prod.example.com',
          autoApprove: false,
          destructive: false,
          riskSummaries: []
        }))
    );
    const formatApprovalCopy = vi.fn(() => copy);
    const preExecute = createPreExecute({ authorize, formatApprovalCopy });
    return { preExecute, authorize, formatApprovalCopy };
  }

  const next = () => Promise.resolve({ kind: 'allow', viaNext: true });

  it('refuses to be built without both collaborators', () => {
    expect(() => createPreExecute({})).toThrow(TypeError);
    expect(() => createPreExecute({ authorize: async () => ({}) })).toThrow(TypeError);
  });

  it('lets the built-in probe through without asking anybody', async () => {
    const { preExecute, authorize } = stage();
    const decision = await preExecute({ name: 'at_terminal_get_hardware_metrics', arguments: {} }, next);
    expect(decision).toEqual({ kind: 'allow' });
    expect(authorize).not.toHaveBeenCalled();
  });

  it('leaves SFTP writes to the authorizer that already owns them', async () => {
    // A per-call ask here would replace the directory-scoped grants the UI offers with a
    // weaker prompt, so this stage does not touch write tools at all.
    const { preExecute, authorize } = stage();
    for (const name of [
      'at_terminal_sftp_write_file',
      'at_terminal_sftp_edit_file',
      'at_terminal_sftp_delete',
      'at_terminal_sftp_rename',
      'at_terminal_ping'
    ]) {
      const decision = await preExecute({ name, arguments: { path: '/srv/a' } }, next);
      expect(decision).toEqual({ kind: 'allow', viaNext: true });
    }
    expect(authorize).not.toHaveBeenCalled();
  });

  it('falls through for an empty command, letting the tool report it', async () => {
    const { preExecute, authorize } = stage();
    const decision = await preExecute({ name: 'at_terminal_run_remote_command', arguments: { command: '   ' } }, next);
    expect(decision).toEqual({ kind: 'allow', viaNext: true });
    expect(authorize).not.toHaveBeenCalled();
  });

  it('falls through when it cannot decide, instead of denying', async () => {
    // A failed authorization is not an approval. Falling through leaves the tool body's own
    // check — and its own error message — in charge, which is exactly the 0.2.0 behaviour.
    const { preExecute } = stage({
      authorize: async () => {
        throw new Error('the services are still starting');
      }
    });
    const decision = await preExecute({ name: 'at_terminal_run_remote_command', arguments: { command: 'uptime' } }, next);
    expect(decision).toEqual({ kind: 'allow', viaNext: true });
  });

  it('allows a command the server trusts, and records that nobody was asked', async () => {
    const { preExecute } = stage({
      authorize: async () => ({
        serverLabel: 'Production',
        host: 'prod.example.com',
        autoApprove: true,
        destructive: false,
        riskSummaries: []
      })
    });
    const exec: Record<string, unknown> = { name: 'at_terminal_run_remote_command', arguments: { command: 'uptime' } };
    expect(await preExecute(exec, next)).toEqual({ kind: 'allow' });
    expect(readPreExecuteDecision(exec)).toBe('auto-approved');
  });

  it('asks for a command the policy does not clear, using the one dialog builder', async () => {
    const { preExecute, formatApprovalCopy } = stage();
    const exec: Record<string, unknown> = {
      name: 'at_terminal_run_remote_command',
      arguments: { command: 'systemctl restart nginx', cwd: '/srv' }
    };
    const decision = await preExecute(exec, next);
    expect(decision).toEqual({ kind: 'ask', reason: copy.reason, displayReason: copy.displayReason });
    expect(formatApprovalCopy).toHaveBeenCalledWith({
      serverLabel: 'Production',
      host: 'prod.example.com',
      command: 'systemctl restart nginx',
      destructive: false,
      riskSummaries: []
    });
    expect(readPreExecuteDecision(exec)).toBe('asked');
  });

  it('normalises the target so the body is not asked twice for the same command', async () => {
    const { preExecute, authorize } = stage();
    const exec = { name: 'at_terminal_run_remote_command', arguments: { command: '  uptime ', serverId: 'srv-1' } };
    await preExecute(exec, next);
    expect(authorize).toHaveBeenCalledWith({ serverId: 'srv-1', command: 'uptime', cwd: undefined });
    expect(readPreExecuteDecision(exec)).toBe('asked');
  });
});

describe('the pre-execute hand-off', () => {
  it("is per execution, so one call cannot inherit another call's answer", () => {
    const first: Record<string, unknown> = {};
    const second: Record<string, unknown> = {};
    recordDecision(first, 'asked');
    expect(readPreExecuteDecision(first)).toBe('asked');
    expect(readPreExecuteDecision(second)).toBeUndefined();
    // A non-object must be ignored rather than throw: `exec` is the registry's, but a
    // direct service call has none.
    expect(() => recordDecision(undefined, 'asked')).not.toThrow();
    expect(readPreExecuteDecision('not an object')).toBeUndefined();
  });

  it('keeps the full verdict readable only for the exact arguments it was produced for', async () => {
    const preExecute = createPreExecute({
      authorize: async () => ({
        server: { id: 'srv-1', label: 'Production', host: 'prod.example.com' },
        authorization: { autoApprove: true, destructive: false, riskSummaries: [] },
        resolvedBy: 'explicit'
      }),
      formatApprovalCopy: () => ({ reason: 'reason', displayReason: 'display' })
    });
    const exec: Record<string, unknown> = {
      name: 'at_terminal_run_remote_command',
      arguments: { command: '  uptime ', serverId: 'srv-1' }
    };
    await preExecute(exec, () => Promise.resolve({ kind: 'allow', viaNext: true }));

    const signature = commandSignature({ serverId: 'srv-1', command: 'uptime' });
    const context = readPreExecuteContext(exec, signature);
    expect(context).toMatchObject({ decision: 'auto-approved', signature });
    expect((context?.result as { server: { id: string } }).server.id).toBe('srv-1');

    // Same exec, different arguments: the gate never saw this command, so the verdict must
    // not be reusable — this is the branch that forces a fresh evaluation.
    expect(readPreExecuteContext(exec, commandSignature({ serverId: 'srv-1', command: 'rm -rf /' }))).toBeUndefined();
    // A decision recorded without a verdict cannot authorize a body either.
    const bare: Record<string, unknown> = {};
    recordDecision(bare, 'asked');
    expect(readPreExecuteContext(bare, commandSignature({ command: 'uptime' }))).toBeUndefined();
  });

  it('normalises the signature the same way for absent and blank optional fields', () => {
    expect(commandSignature({ command: '  uptime  ' })).toBe(commandSignature({ command: 'uptime', serverId: '', cwd: '' }));
    expect(commandSignature({ serverId: 'a', command: 'x', cwd: '/srv' })).not.toBe(
      commandSignature({ serverId: 'b', command: 'x', cwd: '/srv' })
    );
  });

  it('rejects a pre-execute decision when the expected signature no longer matches', () => {
    const exec: Record<string, unknown> = {};
    const expected = commandSignature({ serverId: 'srv-1', command: 'uptime' });
    recordDecision(exec, 'asked', { signature: expected, result: { ok: true } });

    expect(readPreExecuteDecision(exec, expected)).toBe('asked');
    expect(readPreExecuteDecision(exec, commandSignature({ serverId: 'srv-1', command: 'rm -rf /' }))).toBeUndefined();
    // Without an expected signature, the 1-arg form remains backward-compatible.
    expect(readPreExecuteDecision(exec)).toBe('asked');
  });
});
