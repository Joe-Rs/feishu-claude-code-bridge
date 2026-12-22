import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedMessage } from '@larksuite/channel';
import { PendingQueue } from '../../../src/bot/pending-queue.js';

function msg(id: string): NormalizedMessage {
  return {
    messageId: id,
    chatId: 'oc_chat',
    chatType: 'p2p',
    content: `hello ${id}`,
    contentType: 'text',
    resources: [],
    senderId: 'ou_sender',
    mentionedBot: false,
  } as NormalizedMessage;
}

describe('PendingQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('merges messages within the debounce window into a single flush batch', () => {
    const flushed: Array<{ scope: string; ids: string[] }> = [];
    const queue = new PendingQueue(600, (scope, batch) => {
      flushed.push({ scope, ids: batch.map((m) => m.messageId) });
    });

    queue.push('oc_chat', msg('m1'));
    vi.advanceTimersByTime(300);
    queue.push('oc_chat', msg('m2'));
    vi.advanceTimersByTime(300);
    // 第二条消息重置了静默窗口，还不该 flush
    expect(flushed).toHaveLength(0);
    vi.advanceTimersByTime(301);

    expect(flushed).toEqual([{ scope: 'oc_chat', ids: ['m1', 'm2'] }]);
  });

  it('flushes separate scopes independently', () => {
    const flushed: string[] = [];
    const queue = new PendingQueue(600, (scope) => {
      flushed.push(scope);
    });

    queue.push('oc_a', msg('a1'));
    vi.advanceTimersByTime(100);
    queue.push('oc_b', msg('b1'));
    vi.advanceTimersByTime(510);
    expect(flushed).toEqual(['oc_a']);
    vi.advanceTimersByTime(100);
    expect(flushed).toEqual(['oc_a', 'oc_b']);
  });

  it('buffers while blocked and flushes after unblock arms a fresh quiet window', () => {
    const flushed: string[][] = [];
    const queue = new PendingQueue(600, (_scope, batch) => {
      flushed.push(batch.map((m) => m.messageId));
    });

    queue.block('oc_chat');
    queue.push('oc_chat', msg('m1'));
    queue.push('oc_chat', msg('m2'));
    vi.advanceTimersByTime(10_000);
    // block 期间绝不 flush，但消息持续累积
    expect(flushed).toHaveLength(0);
    expect(queue.size('oc_chat')).toBe(2);

    queue.unblock('oc_chat');
    vi.advanceTimersByTime(599);
    expect(flushed).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(flushed).toEqual([['m1', 'm2']]);
  });

  it('a timer armed before block() is cancelled by block()', () => {
    const flushed: string[][] = [];
    const queue = new PendingQueue(600, (_scope, batch) => {
      flushed.push(batch.map((m) => m.messageId));
    });

    queue.push('oc_chat', msg('m1'));
    queue.block('oc_chat');
    vi.advanceTimersByTime(10_000);
    expect(flushed).toHaveLength(0);
    expect(queue.size('oc_chat')).toBe(1);
  });

  it('unblock without pending messages does not flush', () => {
    const flushed: string[] = [];
    const queue = new PendingQueue(600, (scope) => {
      flushed.push(scope);
    });

    queue.block('oc_chat');
    queue.unblock('oc_chat');
    vi.advanceTimersByTime(10_000);
    expect(flushed).toHaveLength(0);
  });

  it('cancel drops the buffered batch and returns it', () => {
    const flushed: string[] = [];
    const queue = new PendingQueue(600, (scope) => {
      flushed.push(scope);
    });

    queue.push('oc_chat', msg('m1'));
    queue.push('oc_chat', msg('m2'));
    const dropped = queue.cancel('oc_chat');
    expect(dropped.map((m) => m.messageId)).toEqual(['m1', 'm2']);
    expect(queue.size('oc_chat')).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(flushed).toHaveLength(0);

    // cancel 一个空 scope 返回空数组
    expect(queue.cancel('oc_other')).toEqual([]);
  });

  it('cancelAll clears every scope and its timers', () => {
    const flushed: string[] = [];
    const queue = new PendingQueue(600, (scope) => {
      flushed.push(scope);
    });

    queue.block('oc_a');
    queue.push('oc_a', msg('a1'));
    queue.push('oc_b', msg('b1'));
    queue.cancelAll();
    vi.advanceTimersByTime(10_000);
    expect(flushed).toHaveLength(0);
    expect(queue.size('oc_a')).toBe(0);
    expect(queue.size('oc_b')).toBe(0);
  });

  it('reports the buffered message count per scope', () => {
    const queue = new PendingQueue(600, () => {});
    expect(queue.size('oc_chat')).toBe(0);
    queue.push('oc_chat', msg('m1'));
    queue.push('oc_chat', msg('m2'));
    expect(queue.size('oc_chat')).toBe(2);
    expect(queue.size('oc_other')).toBe(0);
  });
});
