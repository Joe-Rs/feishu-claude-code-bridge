import type { AgentCapability } from '../agent/capability';
import { log } from '../core/logger';
import { resolveModelArg } from '../agent/models';
import type { AgentEvent } from '../agent/types';
import type { ProfileConfig } from '../config/profile-schema';
import type { AccessDecision } from '../policy/access';
import {
  evaluateRunPolicy,
  type AgentAttachment,
  type RunPolicyAllow,
  type RunPolicyReject,
  type ScopeContext,
} from '../policy/run-policy';
import {
  resolveWorkingDirectory,
  type WorkingDirectoryRejectReason,
  type WorkingDirectoryResolveResult,
} from '../policy/workspace';
import type { RunExecution, RunExecutor } from '../runtime/run-executor';
import { RunRejected, type RunRejectedCode } from '../runtime/errors';
import type { SessionCatalog } from '../session/catalog';
import type { SessionStore } from '../session/store';
import type { WorkspaceStore } from '../workspace/store';

export interface StartRunFlowInput {
  scopeId: string;
  scope: ScopeContext;
  prompt: string;
  attachments: AgentAttachment[];
  access: AccessDecision;
  capability: AgentCapability;
  profileConfig: ProfileConfig;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  workspaces: WorkspaceStore;
  executor: RunExecutor;
  now: number;
  stopGraceMs?: number;
  /** User-maintained long-term memory (see agent/memory.ts), injected into
   * the system prompt. Read fresh per run by the caller. */
  memory?: string;
  observability?: {
    profile: string;
    agent: string;
    source: string;
    stage: string;
  };
}

export type RunFlowRejectCode =
  | WorkingDirectoryRejectReason
  | RunPolicyReject['rejectReason']['code']
  | RunRejectedCode;

export type StartRunFlowResult =
  | {
      ok: true;
      execution: RunExecution;
      policy: RunPolicyAllow;
      cwdRealpath: string;
      resumeFrom?: string;
      /** "前情提要" carried into this run's system prompt (see
       * resolveResumeContext). */
      resumeSummary?: string;
    }
  | {
      ok: false;
      rejectReason: {
        code: RunFlowRejectCode;
        userVisible: string;
      };
      workspace?: WorkingDirectoryResolveResult;
    };

export interface RecordRunSessionEventInput {
  scopeId: string;
  sessions: SessionStore;
  sessionCatalog?: SessionCatalog;
  capability: AgentCapability;
  policy: RunPolicyAllow;
  event: AgentEvent;
}

export async function startRunFlow(input: StartRunFlowInput): Promise<StartRunFlowResult> {
  const requestedCwd =
    input.workspaces.cwdFor(input.scopeId) ?? input.profileConfig.workspaces.default ?? '';
  const workspace = await resolveWorkingDirectory(requestedCwd);
  if (!workspace.ok) {
    return {
      ok: false,
      rejectReason: {
        code: workspace.reason,
        userVisible: workspace.userVisible,
      },
      workspace,
    };
  }

  const policy = evaluateRunPolicy({
    scope: input.scope,
    attachments: input.attachments,
    prompt: input.prompt,
    requestedCwd,
    cwdRealpath: workspace.cwdRealpath,
    access: input.access,
    capability: input.capability,
    profileConfig: input.profileConfig,
    now: input.now,
    codexHome: input.profileConfig.codex?.codexHome,
    inheritCodexHome: input.profileConfig.codex?.inheritCodexHome,
  });
  if (!policy.ok) {
    return {
      ok: false,
      rejectReason: policy.rejectReason,
      workspace,
    };
  }

  const resumeContext = resolveResumeContext({
    scopeId: input.scopeId,
    agentId: input.capability.agentId,
    cwdRealpath: workspace.cwdRealpath,
    policyFingerprint: policy.policyFingerprint,
    ...(input.sessionCatalog ? { sessionCatalog: input.sessionCatalog } : {}),
    sessions: input.sessions,
  });
  const resumeFrom = resumeContext.resumeFrom;
  const sessionId = resumeContext.sessionId;
  const threadId = resumeContext.threadId;
  const resumeSummary = resumeContext.resumeSummary;

  let execution: RunExecution;
  try {
    execution = await input.executor.submit({
      scopeId: input.scopeId,
      policy,
      sessionId,
      threadId,
      model: resolveModelArg(
        input.profileConfig.agentKind,
        input.profileConfig.preferences.model,
      ),
      images:
        input.capability.agentId === 'codex'
          ? policy.attachments
              .filter((attachment) => attachment.kind === 'image' && attachment.decision === 'accepted')
              .map((attachment) => attachment.path)
              .filter((path): path is string => Boolean(path))
          : undefined,
      stopGraceMs: input.stopGraceMs,
      ...(input.memory ? { memory: input.memory } : {}),
      ...(resumeSummary ? { resumeSummary } : {}),
      observability: input.observability,
    });
  } catch (err) {
    if (err instanceof RunRejected) {
      return {
        ok: false,
        rejectReason: {
          code: err.code,
          userVisible:
            err.code === 'reconnect-in-progress'
              ? '当前 bot 正在重连，稍后会继续处理新消息。'
              : err.code === 'run-already-active'
                ? '当前会话已有运行在执行，请稍后再试或先停止当前运行。'
              : '当前无法发起运行，请稍后重试。',
        },
        workspace,
      };
    }
    throw err;
  }

  return {
    ok: true,
    execution,
    policy,
    cwdRealpath: workspace.cwdRealpath,
    ...(resumeFrom ? { resumeFrom } : {}),
    ...(resumeSummary ? { resumeSummary } : {}),
  };
}

export interface ResumeContextInput {
  scopeId: string;
  agentId: 'claude' | 'codex';
  cwdRealpath: string;
  policyFingerprint: string;
  sessionCatalog?: SessionCatalog;
  sessions: SessionStore;
}

export interface ResumeContext {
  sessionId?: string;
  threadId?: string;
  resumeFrom?: string;
  /**
   * "前情提要" for this run: the previous entry's lastSummary, either from an
   * exact identity match or migrated forward when cwd / policy fingerprint
   * changed.
   */
  resumeSummary?: string;
  /** True when an old-identity entry was archived and its summary carried over. */
  migratedSummary?: boolean;
}

/**
 * Resolve which session this run continues, and which "前情提要" travels with
 * it.
 *
 * Exact catalog match (scope + agent + cwd + policy fingerprint) resumes the
 * recorded sessionId/threadId and carries its lastSummary. When the exact
 * match misses because cwd or the policy fingerprint changed, the old entry
 * is NOT silently dropped anymore: its lastSummary is carried forward as the
 * new conversation's resume summary, the old entry is archived, and the next
 * successful run writes a fresh entry under the new identity.
 */
export function resolveResumeContext(input: ResumeContextInput): ResumeContext {
  const result: ResumeContext = {};
  if (input.sessionCatalog) {
    const identity = {
      scopeId: input.scopeId,
      agentId: input.agentId,
      cwdRealpath: input.cwdRealpath,
      policyFingerprint: input.policyFingerprint,
    };
    const catalogEntry = input.sessionCatalog.activeFor(identity);
    if (catalogEntry?.agentId === 'claude') {
      result.sessionId = catalogEntry.sessionId;
      result.resumeFrom = catalogEntry.sessionId;
      if (catalogEntry.lastSummary) result.resumeSummary = catalogEntry.lastSummary;
      return result;
    }
    if (catalogEntry?.agentId === 'codex') {
      result.threadId = catalogEntry.threadId;
      result.resumeFrom = catalogEntry.threadId;
      if (catalogEntry.lastSummary) result.resumeSummary = catalogEntry.lastSummary;
      return result;
    }

    // Identity mismatch. Only migrate context when the identity actually
    // changed (cwd / policy fingerprint): an entry archived under the SAME
    // identity means an explicit `/new` — the user asked for a fresh
    // conversation, so its summary must not leak forward.
    const prior = input.sessionCatalog.latestFor(input.scopeId, input.agentId);
    const identityChanged = Boolean(
      prior &&
        (prior.cwdRealpath !== input.cwdRealpath ||
          prior.policyFingerprint !== input.policyFingerprint),
    );
    if (prior && identityChanged && prior.lastSummary) {
      result.resumeSummary = prior.lastSummary;
      result.migratedSummary = true;
      log.info('session', 'summary-migrated', {
        scopeId: input.scopeId,
        agentId: input.agentId,
        fromCwd: prior.cwdRealpath,
        toCwd: input.cwdRealpath,
      });
    }
    if (prior && identityChanged && prior.status === 'active') {
      input.sessionCatalog.archiveActive({
        scopeId: prior.scopeId,
        agentId: prior.agentId,
        cwdRealpath: prior.cwdRealpath,
        policyFingerprint: prior.policyFingerprint,
      });
    }
  }

  if (result.resumeFrom) return result;

  if (input.agentId === 'claude') {
    const resumeFrom = input.sessions.resumeFor(input.scopeId, input.cwdRealpath);
    if (resumeFrom) {
      result.sessionId = resumeFrom;
      result.resumeFrom = resumeFrom;
      return result;
    }
    const stale = input.sessions.getRaw(input.scopeId);
    if (stale?.cwd && stale.cwd !== input.cwdRealpath) {
      input.sessions.clear(input.scopeId);
      log.info('session', 'stale-cwd-cleared', {
        scopeId: input.scopeId,
        fromCwd: stale.cwd,
        toCwd: input.cwdRealpath,
      });
    }
  }
  return result;
}

export function recordRunSessionEvent(input: RecordRunSessionEventInput): void {
  if (input.event.type !== 'system') return;
  if (input.capability.agentId === 'claude' && input.event.sessionId) {
    const cwdRealpath = input.event.cwd ?? input.policy.cwdRealpath;
    input.sessions.set(input.scopeId, input.event.sessionId, cwdRealpath);
    input.sessionCatalog?.upsertActive({
      scopeId: input.scopeId,
      agentId: 'claude',
      cwdRealpath,
      policyFingerprint: input.policy.policyFingerprint,
      sessionId: input.event.sessionId,
    });
    return;
  }
  if (input.capability.agentId === 'codex' && input.event.threadId) {
    input.sessionCatalog?.upsertActive({
      scopeId: input.scopeId,
      agentId: 'codex',
      cwdRealpath: input.policy.cwdRealpath,
      policyFingerprint: input.policy.policyFingerprint,
      threadId: input.event.threadId,
    });
  }
}
