/**
 * AT Terminal's tool policy: one table, one guard, one pre-execute stage.
 *
 * Authorization used to live entirely inside `AgentToolService`, which meant every new
 * entry point had to remember to call it. These two stages sit in the *registry*, so a
 * tool that forgets — or a caller that bypasses the tool surface — is still classified,
 * still guarded, and still refused where the answer is not negotiable.
 *
 * The split follows the Host's own semantics, read from the installed
 * `@deepseek-ai/dsh-tools` (`ToolRuntime.prepareExecution`):
 *
 * | stage | shape | what belongs here |
 * |---|---|---|
 * | `tools.guard` | `(exec) => string \| undefined`, **synchronous**, runs *after* an `ask` is granted | denials no human answer can flip: a tool with no classification, a delete of a sensitive path |
 * | `tools/pre-execute` | `async (exec, next)` returning `allow` / `deny` / `ask` / `cancel` | everything negotiable: the per-server trust level and the command policy |
 *
 * A guard that needs I/O would have to be a `pre-execute`, and a `pre-execute` that wanted
 * to overrule a guard could not — the registry applies the guard to the final `allow`,
 * which is why "monotonic" is a property of the runtime rather than a promise here.
 *
 * This module imports nothing. The predicate it needs (`isSensitiveRemotePath`) and the
 * decision it delegates to (`authorizeCommand`) are injected, because both live in the
 * TypeScript half and a second copy of either would be the drift this file exists to stop.
 */

/** Every tool name this bundle registers carries this prefix. */
export const TOOL_PREFIX = 'at_terminal_'

/** The categories a row may declare. Anything else is a table bug, not a new kind of tool. */
export const RISK_CATEGORIES = Object.freeze(['read', 'command', 'write-remote', 'destructive', 'ui'])

/**
 * The coverage table. **Every registered tool has a row, and every row is a registered
 * tool** — `verify.mjs` asserts both directions, so a tool cannot be added without deciding
 * what it is, and a row cannot outlive the tool it describes.
 *
 * | risk | meaning |
 * |---|---|
 * | `read` | reaches a host or the local state and changes neither |
 * | `command` | runs a command line: the per-server trust level decides who asks |
 * | `write-remote` | writes through SFTP: `SftpWriteAuthorizer` owns the prompt |
 * | `destructive` | removes something: never auto-approved, and sensitive paths are refused outright |
 * | `ui` | changes what the user sees, not what a server holds |
 */
export const TOOL_POLICY = Object.freeze({
  at_terminal_ping: Object.freeze({ risk: 'read', parallel: true }),
  at_terminal_list_ssh_servers: Object.freeze({ risk: 'read', parallel: true }),
  at_terminal_get_terminal_context: Object.freeze({ risk: 'read', parallel: true }),
  at_terminal_run_remote_command: Object.freeze({ risk: 'command' }),
  at_terminal_sftp_list_directory: Object.freeze({ risk: 'read', parallel: true }),
  at_terminal_sftp_stat_path: Object.freeze({ risk: 'read', parallel: true }),
  at_terminal_sftp_read_file: Object.freeze({ risk: 'read', parallel: true }),
  at_terminal_sftp_edit_file: Object.freeze({ risk: 'write-remote' }),
  at_terminal_sftp_write_file: Object.freeze({ risk: 'write-remote' }),
  at_terminal_sftp_create_file: Object.freeze({ risk: 'write-remote' }),
  at_terminal_sftp_create_directory: Object.freeze({ risk: 'write-remote' }),
  at_terminal_sftp_rename: Object.freeze({ risk: 'write-remote' }),
  at_terminal_sftp_delete: Object.freeze({ risk: 'destructive', guard: 'refuse-sensitive-path' }),
  // A patch is a write through SFTP; `SftpWriteAuthorizer` owns every per-file prompt, and
  // the service refuses sensitive delete/move targets during its own preflight. It is not a
  // `command`: nothing reaches a shell.
  at_terminal_sftp_apply_patch: Object.freeze({ risk: 'write-remote' }),
  at_terminal_open_monitor: Object.freeze({ risk: 'ui' }),
  at_terminal_get_hardware_metrics: Object.freeze({ risk: 'read', probe: 'builtin', parallel: true }),
  at_terminal_get_agent_execution_status: Object.freeze({ risk: 'read' }),
  // Job control is not a command and never reaches a host: `read` stops the output it
  // collects, and `disturb` names what `job_kill` really does. It is graded `command`
  // because it can end a process the user started on purpose — but the prompt belongs to
  // whoever started the job, not to this call: killing a job you already have is the
  // undo, and asking again for it would teach the user to approve without reading.
  at_terminal_job_output: Object.freeze({ risk: 'read' }),
  at_terminal_job_kill: Object.freeze({ risk: 'command', jobControl: true })
})

/** The row for `name`, or `undefined` when this tool is not ours or is unclassified. */
export function classify(name) {
  if (typeof name !== 'string' || !name.startsWith(TOOL_PREFIX)) return undefined
  return Object.prototype.hasOwnProperty.call(TOOL_POLICY, name) ? TOOL_POLICY[name] : undefined
}

/** Whether `name` looks like ours at all, classified or not. */
export function isOwnTool(name) {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX)
}

/**
 * What `pre-execute` concluded for one execution, so the tool body does not ask again.
 *
 * The registry mints one `exec` object per call and hands the *same* object to
 * `tools/pre-execute` and to `tool.execute(args, exec)`, so a `WeakMap` keyed on it needs
 * no plumbing through arguments and cannot leak between calls. The installed
 * `dsh-tool-present` uses the same shape for the same reason.
 *
 * `asked` means "the Host already put this to the user and the body only runs because the
 * answer was `allowed-once`" — a rejected or cancelled approval never reaches dispatch, so
 * the marker cannot be read as consent it did not get.
 */
const decisions = new WeakMap()

/**
 * Normalise `(serverId, command, cwd)` into the one string a hand-off can be matched on.
 *
 * The gate and the tool body must agree on this exact normalisation or a matching call
 * would be treated as a different one and evaluated twice — the duplication PERF-04
 * removes. `command` is trimmed because `pre-execute` trims it before deciding, and an
 * empty `serverId`/`cwd` is absent, not a value.
 *
 * @param {{ serverId?: unknown, command?: unknown, cwd?: unknown }} input
 * @returns {string}
 */
export function commandSignature(input = {}) {
  const serverId = typeof input.serverId === 'string' && input.serverId !== '' ? input.serverId : ''
  const command = typeof input.command === 'string' ? input.command.trim() : ''
  const cwd = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : ''
  return JSON.stringify([serverId, command, cwd])
}

/**
 * @param {object} exec
 * @param {'auto-approved' | 'asked'} decision
 * @param {{ signature: string, result: unknown }} [context] the full verdict, when known
 */
export function recordDecision(exec, decision, context) {
  if (exec === null || typeof exec !== 'object') return
  if (context === undefined) {
    // Kept for callers that only know the decision. `readPreExecuteDecision` still reads
    // this shape; `readPreExecuteContext` deliberately refuses it, because a decision
    // without a verdict cannot let the body skip its own authorization.
    decisions.set(exec, { decision })
    return
  }
  decisions.set(exec, { decision, signature: context.signature, result: context.result })
}

/** @param {object} exec @param {string} [expectedSignature] @returns {'auto-approved' | 'asked' | undefined} */
export function readPreExecuteDecision(exec, expectedSignature) {
  if (exec === null || typeof exec !== 'object') return undefined
  const entry = decisions.get(exec)
  if (entry === undefined) return undefined
  if (typeof entry === 'string') return entry
  if (
    expectedSignature !== undefined &&
    entry.signature !== undefined &&
    entry.signature !== expectedSignature
  ) {
    return undefined
  }
  return entry.decision
}

/**
 * Read the full pre-execute verdict for one execution, but only when it was produced for
 * exactly these arguments.
 *
 * A signature mismatch is not a degraded hit — it is the proof that the arguments changed
 * after the gate decided (middleware rewriting a call, or a bug passing another call's
 * `exec`). The body must then evaluate again; returning the stale verdict would authorize
 * a command nobody saw.
 *
 * @param {object} exec
 * @param {string} expectedSignature
 * @returns {{ decision: 'auto-approved' | 'asked', signature: string, result: unknown } | undefined}
 */
export function readPreExecuteContext(exec, expectedSignature) {
  if (exec === null || typeof exec !== 'object') return undefined
  if (typeof expectedSignature !== 'string') return undefined
  const entry = decisions.get(exec)
  if (entry === undefined || typeof entry === 'string') return undefined
  if (entry.signature !== expectedSignature) return undefined
  if (entry.result === undefined) return undefined
  return { decision: entry.decision, signature: entry.signature, result: entry.result }
}

/**
 * Build the monotonic guard.
 *
 * Two denials live here and only two, because a guard is the one stage nobody can overrule:
 *
 * 1. **A tool with no row.** Registering a new tool without classifying it would otherwise
 *    be the quiet way to add an unguarded entry point. Failing closed is the point.
 * 2. **Deleting a sensitive path through the SFTP tool.** Sensitive paths are where an
 *    agent that is following injected instructions buys persistence, and a delete is the
 *    one operation with nothing to inspect afterwards. The refusal names the way out
 *    (`run_remote_command` with an explicit `rm`), which puts the same intent through the
 *    command policy, the destructive-command warning and the audit trail.
 *
 * The path here is the argument the model wrote, not the `realpath`-resolved path the
 * authorizer sees, so a `..`-laden argument can pass this check — and is then resolved and
 * refused twice by `SftpWriteAuthorizer`. This refuses the obvious form; it does not claim
 * to be the only check.
 *
 * @param {{ isSensitiveRemotePath: (path: string) => boolean }} dependencies
 * @returns {(exec: object) => { reason: string, info: { name: string, code: string } } | undefined}
 */
export function createGuard({ isSensitiveRemotePath } = {}) {
  if (typeof isSensitiveRemotePath !== 'function') {
    throw new TypeError('createGuard() needs isSensitiveRemotePath: a guard must not guess')
  }
  return function guardDenial(exec) {
    const name = exec?.name
    if (!isOwnTool(name)) return undefined
    const entry = classify(name)
    if (entry === undefined) {
      return {
        reason:
          `AT Terminal tool "${name}" has no row in dsh/policy.js, so this build cannot say what it is ` +
          'allowed to do. Add a classification before shipping it.',
        // `ToolGuardDenial.info` is persisted beside the failed call; `auditEntryFrom` turns
        // `code` into the audit row's reason instead of reporting a generic runtime_error.
        info: { name: 'AtTerminalPolicyError', code: 'unclassified_tool_denied' }
      }
    }
    if (entry.guard !== 'refuse-sensitive-path') return undefined
    const path = exec?.arguments?.path
    if (typeof path !== 'string' || path === '') return undefined
    if (!isSensitiveRemotePath(path)) return undefined
    return {
      reason:
        `Refusing to delete "${path}" through ${name}: it is a sensitive system path, and this tool ` +
        'never auto-approves one. Use at_terminal_run_remote_command with an explicit rm if the ' +
        'deletion is really intended — that path goes through the command policy, the destructive ' +
        'warning and the audit trail.',
      info: { name: 'AtTerminalPolicyError', code: 'sensitive_path_denied' }
    }
  }
}

/**
 * Build the `tools/pre-execute` stage.
 *
 * Only `command` tools are decided here. SFTP writes keep their prompt inside
 * `SftpWriteAuthorizer`, which is keyed on `(server, directory)` and cannot be expressed as
 * a single allow/deny — replacing it with a per-call `ask` would silently drop the
 * directory grants the UI offers, which is a worse prompt, not a stricter one.
 *
 * Everything that cannot be decided falls through with `next()`: an empty command, a
 * service that is still starting, a server id that does not resolve. The body then runs its
 * own authorization exactly as it did in 0.2.0, so a failure here degrades the *prompting*
 * to the old behaviour rather than removing the check.
 *
 * @param {{
 *   authorize: (input: { serverId?: string, command: string, cwd?: string }) =>
 *     Promise<{ serverLabel: string, host: string, autoApprove: boolean,
 *               destructive: boolean, riskSummaries?: readonly string[] }>,
 *   formatApprovalCopy: (request: { serverLabel: string, host: string, command: string,
 *     destructive: boolean, riskSummaries?: readonly string[] }) =>
 *     { reason: string, displayReason: string }
 * }} dependencies
 */
export function createPreExecute({ authorize, formatApprovalCopy } = {}) {
  if (typeof authorize !== 'function' || typeof formatApprovalCopy !== 'function') {
    throw new TypeError('createPreExecute() needs authorize() and formatApprovalCopy()')
  }

  return async function preExecute(exec, next) {
    const entry = classify(exec?.name)
    if (entry === undefined) return next()
    // The built-in probe asks nobody: it runs a fixed script that only reads, and making the
    // user approve `uptime` on every call would train them to approve without reading.
    if (entry.probe === 'builtin') return { kind: 'allow' }
    if (entry.risk !== 'command') return next()

    const args = exec?.arguments ?? {}
    const command = typeof args.command === 'string' ? args.command.trim() : ''
    if (command === '') return next()

    const input = {
      serverId: typeof args.serverId === 'string' && args.serverId !== '' ? args.serverId : undefined,
      command,
      cwd: typeof args.cwd === 'string' && args.cwd !== '' ? args.cwd : undefined
    }
    const signature = commandSignature(input)

    let verdict
    try {
      verdict = await authorize(input)
    } catch {
      return next()
    }

    // Two result shapes are supported on purpose: the real composition hands back
    // `{ server, authorization, resolvedBy }` (what the body needs to skip its own check),
    // while older/fake collaborators return the flattened approval fields. Reading both
    // here keeps the gate honest against either, and the stored `result` is always the
    // verdict object the body will re-use.
    const autoApprove = verdict?.authorization?.autoApprove ?? verdict?.autoApprove === true
    const serverLabel = verdict?.server?.label ?? verdict?.serverLabel ?? 'the selected server'
    const host = verdict?.server?.host ?? verdict?.host ?? ''
    const destructive = verdict?.authorization?.destructive ?? verdict?.destructive === true
    const riskSummaries = verdict?.authorization?.riskSummaries ?? verdict?.riskSummaries

    if (autoApprove === true) {
      recordDecision(exec, 'auto-approved', { signature, result: verdict })
      return { kind: 'allow' }
    }

    const copy = formatApprovalCopy({
      serverLabel,
      host,
      command,
      destructive,
      riskSummaries
    })
    // Recorded *before* the prompt: dispatch only happens after `allowed-once`, so a marker
    // that survives to the body is proof the question was asked and answered.
    recordDecision(exec, 'asked', { signature, result: verdict })
    return { kind: 'ask', reason: copy.reason, displayReason: copy.displayReason }
  }
}
