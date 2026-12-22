import { describe, expect, it } from 'vitest';
import { renderCard } from '../../../src/card/run-renderer.js';
import { initialState } from '../../../src/card/run-state.js';

interface CardShape {
  body?: { elements?: Array<{ tag?: string; content?: string }> };
}

function elements(card: unknown): string[] {
  const shape = card as CardShape;
  return (shape.body?.elements ?? [])
    .filter((e) => typeof e.content === 'string')
    .map((e) => e.content as string);
}

describe('run card interjection status line', () => {
  it('hides the status line when there is nothing injected or buffered', () => {
    const card = renderCard({ ...initialState });
    expect(elements(card).join('\n')).not.toContain('已注入');
  });

  it('renders "注入 N 条 / 缓冲 M 条" while the run is live', () => {
    const card = renderCard({
      ...initialState,
      injectedCount: 2,
      bufferedCount: 3,
    });
    const lines = elements(card);
    expect(lines).toContain('⤵️ 已注入 2 条 / 缓冲 3 条');
  });

  it('renders only the injected or only the buffered side when the other is zero', () => {
    expect(elements(renderCard({ ...initialState, injectedCount: 1 }))).toContain(
      '⤵️ 已注入 1 条 / 缓冲 0 条',
    );
    expect(elements(renderCard({ ...initialState, bufferedCount: 4 }))).toContain(
      '⤵️ 已注入 0 条 / 缓冲 4 条',
    );
  });

  it('drops the status line once the run reaches a terminal state', () => {
    const card = renderCard({
      ...initialState,
      terminal: 'done',
      footer: null,
      injectedCount: 2,
      bufferedCount: 3,
    });
    expect(elements(card).join('\n')).not.toContain('已注入');
  });
});
