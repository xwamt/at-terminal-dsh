import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentAuditRecorder } from '../../agent/AgentAuditLog';
import { AgentToolService } from '../../agent/AgentToolService';
import { HardwareMetricsCollector } from '../../agent/HardwareMetricsCollector';
import { LocalHardwareMetricsCollector } from '../../agent/LocalHardwareMetricsCollector';
import { AgentExecutionBridge } from '../../agent/AgentExecutionBridge';
import type { RemoteCommandPolicyEvaluator } from '../../agent/loadRemoteCommandPolicy';
import { RemoteCommandExecutor } from '../../agent/RemoteCommandExecutor';
import { SftpAgentService } from '../../agent/SftpAgentService';
import { SftpWriteAuthorizer } from '../../agent/SftpWriteAuthorizer';
import { ConfigManager } from '../../config/ConfigManager';
import type { Platform } from '../../core/ports';
import { createTerminalPolicyRuntime } from '../../policy-runtime';
import { SftpSession } from '../../sftp/SftpSession';
import { HostKeyStore } from '../../ssh/HostKeyStore';
import { JumpHostPool } from '../../ssh/JumpHostPool';
import { SshConnectionHub } from '../../ssh/SshConnectionHub';
import { warmSsh2 } from '../../ssh/ssh2Loader';
import type { HostKeyVerifier } from '../../ssh/SshConnectionConfig';
import { TerminalContextRegistry } from '../../terminal/TerminalContext';
import type { AgentAuditSummary } from './client/models';
import {
  DshAgentConfirmation,
  type DshApprovalService,
  type DshCallContext,
  type DshUserQuestionsService
} from './confirmation';

export interface DshAgentServiceOptions {
  readonly platform: Platform;
  readonly resolveApproval: () => DshApprovalService | undefined;
  /**
   * `ctx.userQuestions`, used to offer the three SFTP write grants. Optional: without it the
   * confirmation falls back to a one-time yes/no, which is the behaviour this plugin had
   * before the port existed.
   */
  readonly resolveUserQuestions?: () => DshUserQuestionsService | undefined;
  /** Where the one-time "scope question unavailable" warning goes. */
  readonly logger?: { warn(message: string): void };
  readonly getCurrentCallContext: () => DshCallContext | undefined;
  readonly terminalContext?: TerminalContextRegistry;
  readonly policyEvaluator?: RemoteCommandPolicyEvaluator;
  readonly broadcastMonitor?: (event: string, data: unknown) => void;
  readonly metricsCollector?: HardwareMetricsCollector;
  /** Local machine readings; injected only by tests that need a deterministic probe. */
  readonly localMetricsCollector?: LocalHardwareMetricsCollector;
  readonly executionBridge?: AgentExecutionBridge;
  /**
   * The durable audit trail. Mapped onto both services' `audit` option.
   *
   * Separate from `readAuditTail` on purpose: reading the trail and writing to it are two
   * different wirings, and for a long time only the first one existed — the status tool
   * could read `agent-audit.jsonl` while nothing on the service side ever wrote to it, so
   * every `user_approved` / `user_cancelled` / `job_killed` row silently went nowhere.
   */
  readonly audit?: AgentAuditRecorder;
  /**
   * Reads the durable audit trail. Present in the real composition (`dsh/index.js` builds
   * the log and its `tools/result` observer), absent in unit tests that do not care.
   */
  readonly readAuditTail?: (limit: number) => Promise<AgentAuditSummary[] | undefined>;
  /** Whether a browser panel is listening, from the channel's own presence. */
  readonly resolveClientPresence?: () => { sseClients: number; clientHellos: number };
  /**
   * Jump-host tunnel pool shared with the terminal face. Optional for backward
   * compatibility; when absent this service creates and owns its own instance.
   */
  readonly jumpHostPool?: JumpHostPool;
  /**
   * Background SSH connection hub shared by the agent command executor and agent SFTP.
   * Optional so tests can inject one; when absent this factory creates and owns its own.
   */
  readonly sshConnectionHub?: SshConnectionHub;
  /**
   * Test seam: replaces the 50 ms idle timer used by the cold-start warm-up. Injecting one
   * also opts the call in under Vitest, where the default timer is skipped so it cannot
   * outlive a test.
   */
  readonly warmupSchedule?: WarmAgentRuntimeOptions['schedule'];
}

export interface AgentRuntimeWarmupLogger {
  warn(message: string): void;
}

export interface WarmAgentRuntimeOptions {
  /** Where warm-up failures go; the plugin's logger. */
  readonly logger?: AgentRuntimeWarmupLogger;
  /** Returns true once the owning service/plugin began disposal. */
  readonly isDisposed?: () => boolean;
  /**
   * Test seam: replaces `setTimeout(..., 50).unref?.()`. Injecting one also opts the call in
   * under Vitest, where the default timer is skipped so it cannot outlive a test.
   */
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
  /** Test seam for the ssh2 module load. */
  readonly loadSsh2?: () => Promise<unknown>;
  /** Test seam for the command-policy runtime load. */
  readonly loadPolicy?: () => Promise<unknown>;
}

const AGENT_WARMUP_DELAY_MS = 50;

function scheduleAgentWarmup(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
}

function describeWarmupError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function warnWarmup(
  logger: AgentRuntimeWarmupLogger | undefined,
  label: string,
  error: unknown
): void {
  try {
    logger?.warn(`at-terminal: ${label} warm-up failed: ${describeWarmupError(error)}`);
  } catch {
    // A broken logger must not turn an idle warm-up into an unhandled rejection.
  }
}

function runWarmupLoad(
  loader: () => Promise<unknown>,
  label: string,
  logger: AgentRuntimeWarmupLogger | undefined
): void {
  try {
    void Promise.resolve(loader()).catch((error: unknown) => warnWarmup(logger, label, error));
  } catch (error) {
    warnWarmup(logger, label, error);
  }
}

/**
 * Warm the two cold-start costs in the background once the plugin is assembled.
 *
 * ssh2's module body initialises crypto bindings, and the command-policy runtime loads a
 * tree-sitter WASM binary; both are otherwise paid on the first tool call. A 50 ms idle timer
 * keeps that work off the activation path while making the first call find them cached.
 *
 * Returns a cancel function for teardown. Failures are logged and swallowed: a host with an
 * unavailable optional runtime must still boot and answer tools.
 */
export function warmAgentRuntime(options: WarmAgentRuntimeOptions = {}): () => void {
  const { logger, isDisposed, schedule } = options;
  // Vitest: the 50ms timer would outlive short-lived workers and trip fake-timer assertions.
  // An injected scheduler is the explicit opt-in used by tests that assert the contract.
  if (process.env.VITEST && schedule === undefined) return () => undefined;

  let cancelled = false;
  const cancelTimer = (schedule ?? scheduleAgentWarmup)(() => {
    if (cancelled) return;
    try {
      if (isDisposed?.() === true) return;
    } catch {
      return;
    }
    const loadSsh2 = options.loadSsh2 ?? (() => warmSsh2());
    // The policy runtime must be *this* build's evaluator: the dynamic `policy-runtime.js`
    // loader in `loadRemoteCommandPolicy` is the VS Code layout, and in the dsh bundle its
    // missing file is swallowed into an "unavailable" evaluator. Warming that one would do
    // nothing for the real policy check, which is `createDshPolicyEvaluator()` (the
    // tree-sitter WASM under `dsh/policy-assets`). Calling `evaluate()` is what forces the
    // WASM load; the trivial command has no side effects.
    const loadPolicy =
      options.loadPolicy ??
      (() => createDshPolicyEvaluator().evaluate({ sourceText: 'true' }).then(() => undefined));
    runWarmupLoad(loadSsh2, 'ssh2', logger);
    runWarmupLoad(loadPolicy, 'command policy', logger);
  }, AGENT_WARMUP_DELAY_MS);

  return () => {
    cancelled = true;
    cancelTimer();
  };
}

/**
 * The agent face plus the lifetime hooks the plugin composition needs.
 *
 * `AgentToolService` itself has no dispose; the pools are the things here that outlive a
 * single tool call, so exposing them on the returned object keeps teardown explicit
 * without changing any existing caller that only knows `AgentToolService`.
 */
export interface DshAgentToolService extends AgentToolService {
  readonly jumpHostPool: JumpHostPool;
  readonly sshConnectionHub: SshConnectionHub;
  /**
   * Schedule the idle cold-start warm-up for this service instance. Returns a cancel handle;
   * the composition root stores it and calls it before `dispose()`.
   */
  warmAgentRuntime(logger?: AgentRuntimeWarmupLogger): () => void;
  /** Drop cached hub connections and pooled SFTP sessions for one server. */
  evictServer(serverId: string): void;
  dispose(): void;
}

export function resolveDshPolicyAssetDirectory(): string | undefined {
  try {
    const here = typeof __filename !== 'undefined'
      ? dirname(__filename)
      : dirname(fileURLToPath(import.meta.url));
    const localAssets = join(here, 'policy-assets');
    if (existsSync(localAssets)) return localAssets;
    const distAssets = join(here, '..', 'dist', 'policy-assets');
    if (existsSync(distAssets)) return distAssets;
  } catch {}

  try {
    const req = typeof __filename !== 'undefined'
      ? createRequire(__filename)
      : createRequire(import.meta.url);
    const pkg = req.resolve('@at-series/command-policy/package.json');
    const moduleAssets = join(dirname(pkg), 'dist', 'assets');
    if (existsSync(moduleAssets)) return moduleAssets;
  } catch {}

  return undefined;
}

export function createDshPolicyEvaluator(): RemoteCommandPolicyEvaluator {
  const assetDirectory = resolveDshPolicyAssetDirectory();
  return createTerminalPolicyRuntime(assetDirectory ? { assetDirectory } : {});
}

export function createDshAgentToolService(options: DshAgentServiceOptions): DshAgentToolService {
  const { platform } = options;
  const jumpHostPool = options.jumpHostPool ?? new JumpHostPool();
  // Ownership is explicit: an injected pool belongs to the terminal face/composition and must
  // not be disposed here, while a self-created fallback (unit tests, standalone use) does.
  const ownsJumpHostPool = options.jumpHostPool === undefined;
  /**
   * The pool rides on the provider as well as the explicit option.
   *
   * `RemoteCommandExecutor` and `SftpSession` build their handles from this manager without
   * taking a pool in their own constructors; `SshConnectionProvider.jumpHostPool` is the
   * documented seam that lets those paths share the plugin's pool without widening public
   * signatures. `Object.assign` keeps the original ConfigManager instance (and its caches)
   * intact.
   */
  const configManager = Object.assign(new ConfigManager(platform.state, platform.secrets), { jumpHostPool });
  const hostKeyStore = new HostKeyStore(platform.state);
  const hostKeyVerifier: HostKeyVerifier = {
    async verify(host: string, port: number, fingerprint: string): Promise<boolean> {
      const status = await hostKeyStore.check(host, port, fingerprint);
      return status === 'trusted';
    }
  };
  const terminalContext = options.terminalContext ?? new TerminalContextRegistry();
  const confirmation = new DshAgentConfirmation({
    resolveApproval: options.resolveApproval,
    getCurrentCallContext: options.getCurrentCallContext,
    resolveUserQuestions: options.resolveUserQuestions,
    logger: options.logger
  });
  /**
   * One background connection hub for the command executor and agent SFTP. The interactive
   * terminal panel deliberately keeps its own `SshSession` connections: a user closing a
   * tab must never tear down a running agent command.
   */
  const sshConnectionHub = options.sshConnectionHub ?? new SshConnectionHub(configManager, hostKeyVerifier);
  const executor = new RemoteCommandExecutor(configManager, hostKeyVerifier, sshConnectionHub);
  const writeAuthorizer = new SftpWriteAuthorizer({
    confirm: (req) => confirmation.confirmSftpWrite(req)
  });
  const sftp = new SftpAgentService({
    terminalContext,
    // `lease` is present only for background sessions: terminal-bound sessions stay on a
    // dedicated connection (no lease) so closing a tab cannot affect an agent command.
    createSession: (target) =>
      new SftpSession(target.server, configManager, hostKeyVerifier, {
        allowSudoFallback: false,
        ...(target.lease === undefined ? {} : { lease: target.lease })
      }),
    hub: sshConnectionHub,
    authorizer: writeAuthorizer,
    resolveBackgroundServer: (serverId) => configManager.getServer(serverId),
    ...(options.audit === undefined ? {} : { audit: options.audit })
  });

  const policyEvaluator = options.policyEvaluator ?? createDshPolicyEvaluator();
  const metricsCollector = options.metricsCollector ?? new HardwareMetricsCollector({ executor });
  const localMetricsCollector = options.localMetricsCollector ?? new LocalHardwareMetricsCollector();
  const executionBridge = options.executionBridge ?? new AgentExecutionBridge();

  const service = new AgentToolService({
    configManager,
    terminalContext,
    executor,
    sftp,
    confirmation,
    policyEvaluator,
    metricsCollector,
    localMetricsCollector,
    executionBridge,
    ...(options.audit === undefined ? {} : { audit: options.audit }),
    ...(options.readAuditTail === undefined
      ? {}
      : { auditTail: { readRecent: options.readAuditTail } }),
    ...(options.resolveClientPresence === undefined
      ? {}
      : { resolveClientPresence: options.resolveClientPresence }),
    broadcastMonitor: options.broadcastMonitor
  });

  let disposed = false;
  return Object.assign(service, {
    jumpHostPool,
    sshConnectionHub,
    warmAgentRuntime: (logger?: AgentRuntimeWarmupLogger) =>
      warmAgentRuntime({
        logger,
        isDisposed: () => disposed,
        ...(options.warmupSchedule === undefined ? {} : { schedule: options.warmupSchedule }),
        // Warm the evaluator the service actually authorizes with, not the VS Code-layout
        // dynamic loader (whose `policy-runtime.js` does not exist in `dsh/` and silently
        // degrades to an unavailable evaluator). One evaluation forces the tree-sitter WASM
        // to load, so the first real command finds it cached.
        loadPolicy: () => policyEvaluator.evaluate({ sourceText: 'true' }).then(() => undefined)
      }),
    /**
     * Drop every connection cached for one server after its record changed or was deleted.
     * Both the background SSH hub and the pooled SFTP sessions key on the old configuration;
     * leaving either alive would keep using a host/port/key that no longer exists.
     */
    evictServer: (serverId: string) => {
      try {
        sftp.disposeServer(serverId);
      } catch {}
      try {
        sshConnectionHub.evictByServer?.(serverId);
      } catch {}
    },
    dispose: () => {
      disposed = true;
      // Agent-owned connections first: ending them releases their jump tunnels back to the
      // pool, and the pool is disposed afterwards — but only when this factory created it.
      // A shared pool is owned by the terminal face, which disposes it after this call.
      try {
        sftp.dispose();
      } catch {}
      sshConnectionHub.dispose?.();
      if (ownsJumpHostPool) {
        jumpHostPool.dispose();
      }
    }
  });
}
