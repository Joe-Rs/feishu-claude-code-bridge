import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { CodexAdapter } from '../../../src/agent/codex/adapter.js';

/**
 * Codex's interjection contract (degraded): `codex exec ... -` reads its
 * whole prompt from stdin once and we close stdin at spawn, so inject must
 * always return false. The caller (bot/channel.ts intake) then falls back to
 * the per-scope pending queue — the message is delivered after the run ends
 * and is never lost. These tests pin the false-return so a future regression
 * can't silently drop injected messages.
 */
describe('CodexAdapter.inject (degraded)', () => {
  it('always refuses injection, regardless of process state', () => {
    const adapter = new CodexAdapter({
      binary: process.platform === 'win32' ? 'codex.cmd' : 'codex',
      profileStateDir: tmpdir(),
    });
    let run: ReturnType<CodexAdapter['run']>;
    try {
      run = adapter.run({ runId: 'r-inject', prompt: 'hi', cwd: tmpdir() });
    } catch {
      // A missing binary can throw synchronously on some platforms — the
      // inject contract lives on the returned run object, skip if we never
      // got one.
      return;
    }
    expect(run.inject?.('迟到的消息')).toBe(false);
    expect(run.inject?.('再试一次')).toBe(false);
    void run.stop().catch(() => {});
  });
});
