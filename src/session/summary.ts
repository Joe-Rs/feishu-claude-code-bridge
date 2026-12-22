import type { AgentEvent } from '../agent/types';
import type { SessionCatalog, SessionCatalogEntry } from './catalog';
import { log } from '../core/logger';

/**
 * Rule-based run summaries ("前情提要"). No external LLM: a structured text
 * block assembled from what the bridge already observed during a run — start/
 * end time, message counts, tool calls, the main file paths touched, and the
 * tail of the last assistant text. Stored on the session-catalog entry as
 * `lastSummary` and re-injected into the system prompt when the session is
 * later resumed (or carried across a cwd / policy-fingerprint change).
 */

/** Record a summary only when the run did real work — avoids filing
 * "answered one question, used no tools" noise as context. */
export const RUN_SUMMARY_MIN_TOKENS = 2000;
export const RUN_SUMMARY_MIN_TOOL_CALLS = 3;
/** Cap on the "上次进展" snippet (tail of the last assistant text). */
export const RUN_SUMMARY_TEXT_CHARS = 400;
/** Cap on the file-path list per summary. */
export const RUN_SUMMARY_MAX_FILES = 8;

export interface RunObservationSnapshot {
  startedAt: number;
  endedAt?: number;
  /** Terminal `done` with terminationReason 'normal' and no error event. */
  succeeded: boolean;
  toolCalls: number;
  inputTokens?: number;
  outputTokens?: number;
  filePaths: string[];
  lastAssistantText: string;
}

export interface RunObservation {
  observe(evt: AgentEvent): void;
  snapshot(): RunObservationSnapshot;
}

/**
 * Collects summary inputs from the agent event stream. Attach with
 * `processAgentStream(..., observe)` in bot/channel.ts — one instance per
 * run, never shared.
 */
export function createRunObservation(startedAt = Date.now()): RunObservation {
  const filePaths: string[] = [];
  const seenFiles = new Set<string>();
  let endedAt: number | undefined;
  let succeeded = false;
  let sawError = false;
  let toolCalls = 0;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let lastAssistantText = '';

  // File-ish keys on common tool inputs, in priority order.
  const FILE_KEYS = ['file_path', 'notebook_path', 'path', 'url', 'command'] as const;

  const extractFiles = (input: unknown): void => {
    if (!input || typeof input !== 'object') return;
    const record = input as Record<string, unknown>;
    for (const key of FILE_KEYS) {
      const value = record[key];
      if (typeof value !== 'string' || !value.trim()) continue;
      // For `command`, keep just the first token-ish argument that looks like
      // a path; free-form commands are too noisy to list.
      const candidate = key === 'command' ? firstPathLikeToken(value) : value.trim();
      if (!candidate || seenFiles.has(candidate)) continue;
      seenFiles.add(candidate);
      filePaths.push(candidate);
      if (filePaths.length >= RUN_SUMMARY_MAX_FILES * 4) return;
    }
  };

  return {
    observe(evt: AgentEvent): void {
      switch (evt.type) {
        case 'tool_use':
          toolCalls++;
          extractFiles(evt.input);
          break;
        case 'text':
          lastAssistantText = (lastAssistantText + evt.delta).slice(-RUN_SUMMARY_TEXT_CHARS * 2);
          break;
        case 'final_text':
          lastAssistantText = evt.content.slice(-RUN_SUMMARY_TEXT_CHARS * 2);
          break;
        case 'usage':
          if (evt.inputTokens !== undefined) inputTokens = evt.inputTokens;
          if (evt.outputTokens !== undefined) outputTokens = evt.outputTokens;
          break;
        case 'error':
          sawError = true;
          endedAt = Date.now();
          break;
        case 'done':
          endedAt = Date.now();
          succeeded = evt.terminationReason === 'normal' && !sawError;
          break;
        default:
          break;
      }
    },
    snapshot(): RunObservationSnapshot {
      return {
        startedAt,
        endedAt,
        succeeded,
        toolCalls,
        inputTokens,
        outputTokens,
        filePaths: filePaths.slice(0, RUN_SUMMARY_MAX_FILES),
        lastAssistantText: lastAssistantText.slice(-RUN_SUMMARY_TEXT_CHARS),
      };
    },
  };
}

function firstPathLikeToken(command: string): string | undefined {
  for (const token of command.split(/\s+/)) {
    // Strip common shell noise (redirections, quoting) and skip flags.
    const cleaned = token.replace(/^["']|["']$/g, '');
    if (!cleaned || cleaned.startsWith('-')) continue;
    if (/[/\\]/.test(cleaned)) return cleaned;
  }
  return undefined;
}

export function shouldRecordRunSummary(snapshot: RunObservationSnapshot): boolean {
  if (!snapshot.succeeded) return false;
  if (snapshot.toolCalls >= RUN_SUMMARY_MIN_TOOL_CALLS) return true;
  const totalTokens = (snapshot.inputTokens ?? 0) + (snapshot.outputTokens ?? 0);
  return totalTokens >= RUN_SUMMARY_MIN_TOKENS;
}

export interface BuildRunSummaryInput {
  snapshot: RunObservationSnapshot;
  /** How many user messages the run batch carried (1 for an injection). */
  userMessages?: number;
  cwd?: string;
}

/** Render the structured summary text stored as `lastSummary`. */
export function buildRunSummary(input: BuildRunSummaryInput): string {
  const s = input.snapshot;
  const lines: string[] = [];
  const fmt = (ts: number | undefined): string =>
    ts ? new Date(ts).toISOString().replace('T', ' ').slice(0, 19) : '未知';
  lines.push(`时间：${fmt(s.startedAt)} → ${fmt(s.endedAt ?? Date.now())}`);
  lines.push(`工作目录：${input.cwd ?? '未知'}`);
  lines.push(`用户消息：${input.userMessages ?? 1} 条；工具调用：${s.toolCalls} 次`);
  if (s.inputTokens !== undefined || s.outputTokens !== undefined) {
    lines.push(
      `Token：输入 ${s.inputTokens ?? 0} / 输出 ${s.outputTokens ?? 0}`,
    );
  }
  if (s.filePaths.length > 0) {
    lines.push(`涉及文件：\n${s.filePaths.map((p) => `- ${p}`).join('\n')}`);
  }
  const tail = s.lastAssistantText.trim();
  if (tail) {
    const snippet = tail.length > RUN_SUMMARY_TEXT_CHARS
      ? `…${tail.slice(-RUN_SUMMARY_TEXT_CHARS)}`
      : tail;
    lines.push(`上次进展（最后回复片段）：\n${snippet}`);
  } else {
    lines.push('上次进展：（无文本输出）');
  }
  return lines.join('\n');
}

export interface RecordRunSummaryInput {
  sessionCatalog: SessionCatalog;
  entry: SessionCatalogEntry;
  summary: string;
  now?: number;
}

/**
 * Persist `summary` onto an existing active catalog entry (preserving its
 * sessionId/threadId — the entry was upserted by recordRunSessionEvent during
 * the run). Best-effort: assertion failures are logged, never thrown, so a
 * summary must not break the reply flow.
 */
export function recordRunSummary(input: RecordRunSummaryInput): void {
  const { entry } = input;
  try {
    input.sessionCatalog.upsertActive({
      scopeId: entry.scopeId,
      agentId: entry.agentId,
      cwdRealpath: entry.cwdRealpath,
      policyFingerprint: entry.policyFingerprint,
      ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
      ...(entry.threadId ? { threadId: entry.threadId } : {}),
      lastSummary: input.summary,
      now: input.now ?? Date.now(),
    });
  } catch (err) {
    log.warn('session-summary', 'record-failed', {
      key: entry.key,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
