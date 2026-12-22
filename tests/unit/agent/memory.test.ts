import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  appendBridgeMemory,
  bridgeMemoryPath,
  clearBridgeMemory,
  readBridgeMemory,
  sanitizeMemoryKey,
} from '../../../src/agent/memory.js';
import {
  buildBridgeSystemPrompt,
  prefixBridgeSystemPrompt,
} from '../../../src/agent/bridge-system-prompt.js';

const cleanups: Array<() => Promise<void>> = [];

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-memory-test-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('bridge memory store', () => {
  it('returns undefined when the memory file does not exist', async () => {
    const dir = await home();
    expect(await readBridgeMemory('profile-a', dir)).toBeUndefined();
  });

  it('appends lines and reads them back', async () => {
    const dir = await home();
    await appendBridgeMemory('profile-a', '用户偏好中文回复', dir);
    await appendBridgeMemory('profile-a', '项目在 C:/items/trans3', dir);
    expect(await readBridgeMemory('profile-a', dir)).toBe(
      '用户偏好中文回复\n项目在 C:/items/trans3',
    );
    expect(await readFile(bridgeMemoryPath('profile-a', dir), 'utf8')).toBe(
      '用户偏好中文回复\n项目在 C:/items/trans3\n',
    );
  });

  it('treats a blank file as no memory', async () => {
    const dir = await home();
    await appendBridgeMemory('blank', '   \n', dir);
    expect(await readBridgeMemory('blank', dir)).toBeUndefined();
  });

  it('clear removes the file and reports false when absent', async () => {
    const dir = await home();
    await appendBridgeMemory('gone', 'something', dir);
    expect(await clearBridgeMemory('gone', dir)).toBe(true);
    expect(await readBridgeMemory('gone', dir)).toBeUndefined();
    expect(await clearBridgeMemory('gone', dir)).toBe(false);
    await expect(stat(bridgeMemoryPath('gone', dir))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('sanitizes unsafe keys so a scope id cannot escape the memory dir', () => {
    expect(sanitizeMemoryKey('oc_abc:om_def')).toBe('oc_abc_om_def');
    // 路径分隔符都被替换，`../../evil` 变成单个普通文件名（无目录穿越）
    expect(sanitizeMemoryKey('../../evil')).toBe('.._.._evil');
    expect(sanitizeMemoryKey('')).toBe('default');
    expect(bridgeMemoryPath('oc_abc:om_def', '/h')).toBe(
      join('/h', '.claude', 'bridge-memory', 'oc_abc_om_def.md'),
    );
  });
});

describe('system prompt memory / resume-summary wiring', () => {
  it('omits both sections when no memory or summary is given', () => {
    const identity = { openId: 'ou_bot' };
    expect(buildBridgeSystemPrompt(identity)).not.toContain('长期记忆');
    expect(buildBridgeSystemPrompt(identity)).not.toContain('前情提要');
  });

  it('appends a 长期记忆 section from the memory file content', () => {
    const prompt = buildBridgeSystemPrompt({ openId: 'ou_bot' }, { memory: '用户偏好中文回复' });
    expect(prompt).toContain('## 长期记忆');
    expect(prompt).toContain('用户偏好中文回复');
    expect(prompt.indexOf('## 长期记忆')).toBeGreaterThan(prompt.indexOf('你的 open_id'));
  });

  it('appends a 前情提要 section for the resume summary', () => {
    const prompt = buildBridgeSystemPrompt(
      { openId: 'ou_bot' },
      { resumeSummary: '上次进展：完成功能 A' },
    );
    expect(prompt).toContain('## 前情提要');
    expect(prompt).toContain('上次进展：完成功能 A');
  });

  it('keeps the codex stdin prefix form with extras', () => {
    const prompt = prefixBridgeSystemPrompt('帮我看看日志', { openId: 'ou_bot' }, {
      memory: '记住这件事',
      resumeSummary: '前情：修了一半',
    });
    expect(prompt).toContain('## 长期记忆');
    expect(prompt).toContain('记住这件事');
    expect(prompt).toContain('## 前情提要');
    expect(prompt.endsWith('## user_message\n\n帮我看看日志')).toBe(true);
  });

  it('is byte-identical to the base prompt when extras are empty objects', () => {
    const identity = { openId: 'ou_bot', name: '助手' };
    expect(buildBridgeSystemPrompt(identity, {})).toBe(buildBridgeSystemPrompt(identity));
  });
});
