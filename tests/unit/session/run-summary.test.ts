import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RUN_SUMMARY_MAX_FILES,
  RUN_SUMMARY_MIN_TOKENS,
  RUN_SUMMARY_MIN_TOOL_CALLS,
  buildRunSummary,
  createRunObservation,
  recordRunSummary,
  shouldRecordRunSummary,
} from '../../../src/session/summary.js';
import {
  SessionCatalog,
  sessionCatalogKey,
  type SessionCatalogEntry,
} from '../../../src/session/catalog.js';
import { resolveResumeContext } from '../../../src/bot/run-flow.js';
import { SessionStore } from '../../../src/session/store.js';
import type { AgentEvent } from '../../../src/agent/types.js';

const cleanups: Array<() => Promise<void>> = [];

describe('run observation', () => {
  it('collects tool calls, file paths, usage, and the last assistant text', () => {
    const obs = createRunObservation(1000);
    const events: AgentEvent[] = [
      { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/repo/a.ts' } },
      { type: 'tool_result', id: 't1', output: 'ok', isError: false },
      { type: 'tool_use', id: 't2', name: 'Edit', input: { file_path: '/repo/b.ts' } },
      { type: 'text', delta: '第一段 ' },
      { type: 'text', delta: '第二段' },
      { type: 'usage', inputTokens: 500, outputTokens: 300 },
      { type: 'done', terminationReason: 'normal' },
    ];
    for (const evt of events) obs.observe(evt);

    const snap = obs.snapshot();
    expect(snap.succeeded).toBe(true);
    expect(snap.toolCalls).toBe(2);
    expect(snap.filePaths).toEqual(['/repo/a.ts', '/repo/b.ts']);
    expect(snap.inputTokens).toBe(500);
    expect(snap.outputTokens).toBe(300);
    expect(snap.lastAssistantText).toBe('第一段 第二段');
    expect(snap.endedAt).toBeDefined();
  });

  it('marks an errored run as not succeeded even when done follows', () => {
    const obs = createRunObservation();
    obs.observe({ type: 'error', message: 'boom', terminationReason: 'failed' });
    obs.observe({ type: 'done', terminationReason: 'normal' });
    expect(obs.snapshot().succeeded).toBe(false);
  });

  it('dedupes and caps the file-path list', () => {
    const obs = createRunObservation();
    for (let i = 0; i < RUN_SUMMARY_MAX_FILES + 10; i++) {
      obs.observe({ type: 'tool_use', id: `t${i}`, name: 'Read', input: { file_path: `/f/${i}.ts` } });
    }
    obs.observe({ type: 'tool_use', id: 'dup', name: 'Read', input: { file_path: '/f/0.ts' } });
    const snap = obs.snapshot();
    expect(snap.filePaths).toHaveLength(RUN_SUMMARY_MAX_FILES);
    expect(new Set(snap.filePaths).size).toBe(RUN_SUMMARY_MAX_FILES);
  });
});

describe('shouldRecordRunSummary thresholds', () => {
  const base = {
    startedAt: 1000,
    endedAt: 2000,
    succeeded: true,
    toolCalls: 0,
    filePaths: [],
    lastAssistantText: '',
  };

  it('skips failed runs', () => {
    expect(shouldRecordRunSummary({ ...base, succeeded: false })).toBe(false);
  });

  it('records when tool calls reach the threshold', () => {
    expect(
      shouldRecordRunSummary({ ...base, toolCalls: RUN_SUMMARY_MIN_TOOL_CALLS }),
    ).toBe(true);
    expect(
      shouldRecordRunSummary({ ...base, toolCalls: RUN_SUMMARY_MIN_TOOL_CALLS - 1 }),
    ).toBe(false);
  });

  it('records when total tokens reach the threshold', () => {
    expect(
      shouldRecordRunSummary({
        ...base,
        inputTokens: RUN_SUMMARY_MIN_TOKENS - 100,
        outputTokens: 100,
      }),
    ).toBe(true);
    expect(
      shouldRecordRunSummary({
        ...base,
        inputTokens: 100,
        outputTokens: 100,
      }),
    ).toBe(false);
  });
});

describe('buildRunSummary', () => {
  it('renders a structured block with times, counts, files, and progress tail', () => {
    const text = buildRunSummary({
      snapshot: {
        startedAt: Date.UTC(2026, 0, 2, 3, 4, 5),
        endedAt: Date.UTC(2026, 0, 2, 3, 6, 7),
        succeeded: true,
        toolCalls: 4,
        inputTokens: 1200,
        outputTokens: 800,
        filePaths: ['/repo/a.ts'],
        lastAssistantText: '修复完成，测试通过',
      },
      userMessages: 2,
      cwd: '/repo',
    });
    expect(text).toContain('2026-01-02 03:04:05');
    expect(text).toContain('工作目录：/repo');
    expect(text).toContain('用户消息：2 条；工具调用：4 次');
    expect(text).toContain('Token：输入 1200 / 输出 800');
    expect(text).toContain('- /repo/a.ts');
    expect(text).toContain('修复完成，测试通过');
  });
});

describe('recordRunSummary + resume carry-over', () => {
  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  it('persists lastSummary onto the active catalog entry', async () => {
    const catalog = new SessionCatalog(await path());
    catalog.upsertActive({
      scopeId: 'chat-1',
      agentId: 'claude',
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-1',
      sessionId: 'sess-1',
    });

    const entry = catalog.activeFor({
      scopeId: 'chat-1',
      agentId: 'claude',
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-1',
    })!;
    expect(entry).toBeDefined();
    recordRunSummary({
      sessionCatalog: catalog,
      entry,
      summary: '前情：修完了登录 bug',
      now: 5000,
    });
    await catalog.flush();

    expect(
      catalog.activeFor({
        scopeId: 'chat-1',
        agentId: 'claude',
        cwdRealpath: '/repo',
        policyFingerprint: 'fp-1',
      })?.lastSummary,
    ).toBe('前情：修完了登录 bug');
  });

  it('resolveResumeContext carries lastSummary on an exact identity match', () => {
    const catalog = new SessionCatalog(join(tmpdir(), 'unused-catalog.json'));
    catalog.upsertActive({
      scopeId: 'chat-1',
      agentId: 'claude',
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-1',
      sessionId: 'sess-1',
      lastSummary: '上次进展：完成功能 A',
    });

    const result = resolveResumeContext({
      scopeId: 'chat-1',
      agentId: 'claude',
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-1',
      sessionCatalog: catalog,
      sessions: new SessionStore(join(tmpdir(), 'unused-sessions.json')),
    });
    expect(result.resumeFrom).toBe('sess-1');
    expect(result.resumeSummary).toBe('上次进展：完成功能 A');
    expect(result.migratedSummary).toBeUndefined();
  });

  it('migrates lastSummary and archives the old entry after a cwd change', async () => {
    const catalog = new SessionCatalog(await path());
    catalog.upsertActive({
      scopeId: 'chat-1',
      agentId: 'claude',
      cwdRealpath: '/old-repo',
      policyFingerprint: 'fp-1',
      sessionId: 'sess-old',
      lastSummary: '旧目录里做过迁移调研',
    });

    const result = resolveResumeContext({
      scopeId: 'chat-1',
      agentId: 'claude',
      cwdRealpath: '/new-repo',
      policyFingerprint: 'fp-1',
      sessionCatalog: catalog,
      sessions: new SessionStore(join(tmpdir(), 'unused-sessions.json')),
    });

    // 新会话首条 prompt 将携带的前情提要
    expect(result.resumeSummary).toBe('旧目录里做过迁移调研');
    expect(result.migratedSummary).toBe(true);
    expect(result.resumeFrom).toBeUndefined();
    // 旧条目已归档（保留摘要，可追溯），新身份下暂无活动条目
    const archived = catalog
      .entries()
      .find((e) => e.cwdRealpath === '/old-repo' && e.sessionId === 'sess-old');
    expect(archived?.status).toBe('archived');
    expect(archived?.lastSummary).toBe('旧目录里做过迁移调研');
    expect(
      catalog.activeFor({
        scopeId: 'chat-1',
        agentId: 'claude',
        cwdRealpath: '/new-repo',
        policyFingerprint: 'fp-1',
      }),
    ).toBeUndefined();
  });

  it('migrates lastSummary after a policy-fingerprint change', () => {
    const catalog = new SessionCatalog(join(tmpdir(), 'unused-catalog.json'));
    catalog.upsertActive({
      scopeId: 'chat-1',
      agentId: 'claude',
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-old',
      sessionId: 'sess-old',
      lastSummary: '旧策略下的上下文',
    });

    const result = resolveResumeContext({
      scopeId: 'chat-1',
      agentId: 'claude',
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-new',
      sessionCatalog: catalog,
      sessions: new SessionStore(join(tmpdir(), 'unused-sessions.json')),
    });
    expect(result.resumeSummary).toBe('旧策略下的上下文');
    expect(result.migratedSummary).toBe(true);
    expect(
      catalog
        .entries()
        .find((e) => e.policyFingerprint === 'fp-old')?.status,
    ).toBe('archived');
  });

  it('does NOT leak a summary after an explicit /new (same-identity archive)', () => {
    const catalog = new SessionCatalog(join(tmpdir(), 'unused-catalog.json'));
    catalog.upsertActive({
      scopeId: 'chat-1',
      agentId: 'claude',
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-1',
      sessionId: 'sess-1',
      lastSummary: '旧对话内容',
    });
    // /new archives the current-identity entry and clears the session store.
    catalog.archiveActive({
      scopeId: 'chat-1',
      agentId: 'claude',
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-1',
    });

    const result = resolveResumeContext({
      scopeId: 'chat-1',
      agentId: 'claude',
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-1',
      sessionCatalog: catalog,
      sessions: new SessionStore(join(tmpdir(), 'unused-sessions.json')),
    });
    expect(result.resumeSummary).toBeUndefined();
    expect(result.migratedSummary).toBeUndefined();
  });

  it('falls back to the session store and clears a stale-cwd entry', () => {
    const sessions = new SessionStore(join(tmpdir(), 'unused-sessions.json'));
    sessions.set('chat-1', 'sess-store', '/repo');
    const result = resolveResumeContext({
      scopeId: 'chat-1',
      agentId: 'claude',
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-1',
      sessions,
    });
    expect(result.resumeFrom).toBe('sess-store');

    const stale = new SessionStore(join(tmpdir(), 'unused-sessions.json'));
    stale.set('chat-2', 'sess-stale', '/other');
    const cleared = resolveResumeContext({
      scopeId: 'chat-2',
      agentId: 'claude',
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-1',
      sessions: stale,
    });
    expect(cleared.resumeFrom).toBeUndefined();
    expect(stale.getRaw('chat-2')?.sessionId).toBeUndefined();
  });

  it('preserves threadId semantics for codex entries', () => {
    const catalog = new SessionCatalog(join(tmpdir(), 'unused-catalog.json'));
    catalog.upsertActive({
      scopeId: 'chat-1',
      agentId: 'codex',
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-1',
      threadId: 'thread-1',
      lastSummary: 'codex 上次进展',
    });
    const result = resolveResumeContext({
      scopeId: 'chat-1',
      agentId: 'codex',
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-1',
      sessionCatalog: catalog,
      sessions: new SessionStore(join(tmpdir(), 'unused-sessions.json')),
    });
    expect(result.threadId).toBe('thread-1');
    expect(result.resumeSummary).toBe('codex 上次进展');
  });
});

describe('catalog lastSummary persistence round-trip', () => {
  it('survives load() from disk', async () => {
    const p = await path();
    const catalog = new SessionCatalog(p);
    const identity = {
      scopeId: 'chat-1',
      agentId: 'claude' as const,
      cwdRealpath: '/repo',
      policyFingerprint: 'fp-1',
    };
    catalog.upsertActive({ ...identity, sessionId: 'sess-1' });
    const entry: SessionCatalogEntry = catalog.activeFor(identity)!;
    recordRunSummary({ sessionCatalog: catalog, entry, summary: '落盘摘要' });
    await catalog.flush();

    const reloaded = new SessionCatalog(p);
    await reloaded.load();
    expect(reloaded.activeFor(identity)?.lastSummary).toBe('落盘摘要');
    expect(
      sessionCatalogKey({
        scopeId: 'chat-1',
        agentId: 'claude',
        cwdRealpath: '/repo',
        policyFingerprint: 'fp-1',
      }),
    ).toBe(reloaded.entries()[0]!.key);
  });
});

async function path(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'run-summary-test-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'catalog.json');
}
