import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => ({
  spawnProcess: vi.fn(),
}));

vi.mock('../../../src/platform/spawn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/platform/spawn')>();
  return { ...actual, spawnProcess: spawnMock.spawnProcess };
});

import { ClaudeAdapter } from '../../../src/agent/claude/adapter';
import type { AgentEvent } from '../../../src/agent/types';

interface FakeChild extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn>;
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 4242;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn();
  return child;
}

function streamUser(text: string): string {
  return (
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text }] },
    }) + String.fromCharCode(10)
  );
}

function line(): string {
  return String.fromCharCode(10);
}

function parseStreamUser(lineText: string): string {
  const parsed = JSON.parse(lineText.trim()) as {
    message?: { content?: Array<{ type?: string; text?: string }> };
  };
  return parsed.message?.content?.[0]?.text ?? '';
}

function readLine(stream: PassThrough): Promise<string> {
  return new Promise((resolve) => {
    let buf = '';
    const onData = (chunk: Buffer | string): void => {
      buf += chunk.toString();
      if (buf.includes(line())) {
        stream.off('data', onData);
        resolve(buf);
      }
    };
    stream.on('data', onData);
  });
}

function assistant(text: string): string {
  return JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } }) + line();
}

function result(): string {
  return (
    JSON.stringify({
      type: 'result',
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0 },
      total_cost_usd: 0,
    }) + line()
  );
}

beforeEach(() => {
  spawnMock.spawnProcess.mockReset();
});

describe('ClaudeAdapter interjection (same session)', () => {
  it('injects a second user message into the same process and only finishes after both results', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();

    const run = adapter.run({ runId: 'r1', prompt: 'first', cwd: '/tmp' });
    expect(parseStreamUser(await readLine(child.stdin))).toBe('first');

    expect(run.inject?.('second')).toBe(true);
    expect(parseStreamUser(await readLine(child.stdin))).toBe('second');

    // 前一条消息的结果先到：此时还有一条注入消息未产出 result，run 不能结束
    child.stdout.write(assistant('A1'));
    child.stdout.write(result());
    // 第二条消息的结果到达后才允许 done
    child.stdout.write(assistant('A2'));
    child.stdout.write(result());
    child.stdout.end();
    child.exitCode = 0;
    child.emit('exit', 0);

    const events: AgentEvent[] = [];
    for await (const event of run.events) events.push(event);

    const texts = events.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta);
    expect(texts).toEqual(['A1', 'A2']);
    expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
  });

  it('refuses injection after the run has completed', async () => {
    const child = fakeChild();
    spawnMock.spawnProcess.mockReturnValue(child);
    const adapter = new ClaudeAdapter();

    const run = adapter.run({ runId: 'r2', prompt: 'only', cwd: '/tmp' });
    expect(parseStreamUser(await readLine(child.stdin))).toBe('only');

    child.stdout.write(assistant('done'));
    child.stdout.write(result());
    child.stdout.end();
    child.exitCode = 0;
    child.emit('exit', 0);
    const events: AgentEvent[] = [];
    for await (const event of run.events) events.push(event);

    expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
    // stdin 已被关闭，不能再注入
    expect(run.inject?.('late')).toBe(false);
  });
});
