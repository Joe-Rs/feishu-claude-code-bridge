import { mkdir, readFile, rm, appendFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { log } from '../core/logger';

/**
 * Long-term memory store ("持久记忆"), user-maintained via the `/memory`
 * command. One markdown file per key (profile name or scope id) under
 * `~/.claude/bridge-memory/`. Contents are injected into the system prompt as
 * a "长期记忆" section on every run — read fresh each time, never cached, so
 * an edit takes effect on the very next message.
 *
 * The store is intentionally dumb: plain text, no schema, no locking. The
 * user owns the content; the bridge only reads it and appends/clears on
 * command.
 */

export function bridgeMemoryDir(home: string = homedir()): string {
  return join(home, '.claude', 'bridge-memory');
}

/** Replace anything outside [A-Za-z0-9._-] so a scope id like
 * `oc_xxx:om_yy` can't escape the memory directory. */
export function sanitizeMemoryKey(key: string): string {
  const cleaned = key.replace(/[^A-Za-z0-9._-]/g, '_');
  return cleaned || 'default';
}

export function bridgeMemoryPath(key: string, home: string = homedir()): string {
  return join(bridgeMemoryDir(home), `${sanitizeMemoryKey(key)}.md`);
}

/** Read the memory file for `key`. Returns undefined when missing or blank —
 * the caller then injects nothing, exactly like before this feature existed. */
export async function readBridgeMemory(
  key: string,
  home: string = homedir(),
): Promise<string | undefined> {
  try {
    const content = await readFile(bridgeMemoryPath(key, home), 'utf8');
    const trimmed = content.trim();
    return trimmed ? trimmed : undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    log.warn('memory', 'read-failed', {
      key,
      err: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/** Append a line to the memory file (creating it on first write). */
export async function appendBridgeMemory(
  key: string,
  text: string,
  home: string = homedir(),
): Promise<string> {
  const path = bridgeMemoryPath(key, home);
  await mkdir(bridgeMemoryDir(home), { recursive: true });
  await appendFile(path, `${text.trimEnd()}\n`, 'utf8');
  log.info('memory', 'appended', { key, path, chars: text.length });
  return path;
}

/** Delete the memory file. Returns true when a file was actually removed. */
export async function clearBridgeMemory(
  key: string,
  home: string = homedir(),
): Promise<boolean> {
  const path = bridgeMemoryPath(key, home);
  try {
    await rm(path, { force: false });
    log.info('memory', 'cleared', { key, path });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    log.warn('memory', 'clear-failed', {
      key,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
