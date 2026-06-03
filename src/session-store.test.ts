import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { SessionStore, type StoredSession } from './session-store';
import { Logger } from './logger';

/** Silence log output during tests. */
const quiet = new Logger('silent');

/** Make a throwaway dir for a single test and clean it up afterwards. */
function tmpDir(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-store-'));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function entry(over: Partial<StoredSession> = {}): StoredSession {
  const now = Date.now();
  return {
    claudeSessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    cwd: '/work',
    createdAt: now,
    lastActivityAt: now,
    messageCount: 1,
    ...over,
  };
}

test('round-trip: put then reload returns the entry', () => {
  const { dir, cleanup } = tmpDir();
  try {
    const a = new SessionStore({ dir, logger: quiet });
    a.load();
    const e = entry({ claudeSessionId: 'round-trip-id' });
    a.put('C123:1700000000.000100', e);

    // Simulate a process restart: a brand-new store over the same dir.
    const b = new SessionStore({ dir, logger: quiet });
    b.load();
    assert.deepEqual(b.get('C123:1700000000.000100'), e);
    assert.equal(b.size, 1);
  } finally {
    cleanup();
  }
});

test('missing file: load on an empty dir starts empty without throwing', () => {
  const { dir, cleanup } = tmpDir();
  try {
    const s = new SessionStore({ dir, logger: quiet });
    assert.doesNotThrow(() => s.load());
    assert.equal(s.size, 0);
  } finally {
    cleanup();
  }
});

test('corrupt file: malformed JSON is backed up and the store starts fresh', () => {
  const { dir, cleanup } = tmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'sessions.json'), '{ this is not valid json ');
    const s = new SessionStore({ dir, logger: quiet });
    assert.doesNotThrow(() => s.load());
    assert.equal(s.size, 0);

    const backups = fs.readdirSync(dir).filter((f) => f.startsWith('sessions.json.corrupt-'));
    assert.equal(backups.length, 1, 'expected exactly one corrupt backup file');
    // Original path no longer holds the bad content.
    assert.equal(fs.existsSync(path.join(dir, 'sessions.json')), false);
  } finally {
    cleanup();
  }
});

test('TTL pruning: entries older than the cutoff are dropped on load', () => {
  const { dir, cleanup } = tmpDir();
  try {
    const now = 1_000 * 24 * 60 * 60 * 1000; // day 1000 in epoch ms
    const day = 24 * 60 * 60 * 1000;
    const fresh = entry({ claudeSessionId: 'fresh', lastActivityAt: now - 1 * day });
    const stale = entry({ claudeSessionId: 'stale', lastActivityAt: now - 40 * day });
    fs.writeFileSync(
      path.join(dir, 'sessions.json'),
      JSON.stringify({ fresh: fresh, stale: stale }, null, 2),
    );

    const s = new SessionStore({ dir, ttlDays: 30, logger: quiet, now: () => now });
    s.load();
    assert.equal(s.has('fresh'), true);
    assert.equal(s.has('stale'), false);

    // Pruned result is written back to disk.
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'sessions.json'), 'utf8'));
    assert.deepEqual(Object.keys(onDisk), ['fresh']);
  } finally {
    cleanup();
  }
});

test('atomic write: no .tmp left behind and file mode is 0600', () => {
  const { dir, cleanup } = tmpDir();
  try {
    const s = new SessionStore({ dir, logger: quiet });
    s.load();
    s.put('dm:C999', entry());

    assert.equal(fs.existsSync(path.join(dir, 'sessions.json.tmp')), false);
    const mode = fs.statSync(path.join(dir, 'sessions.json')).mode & 0o777;
    assert.equal(mode, 0o600, `expected 0600, got ${mode.toString(8)}`);
  } finally {
    cleanup();
  }
});

test('delete: removes an entry and flushes', () => {
  const { dir, cleanup } = tmpDir();
  try {
    const s = new SessionStore({ dir, logger: quiet });
    s.load();
    s.put('k', entry());
    s.delete('k');
    assert.equal(s.has('k'), false);

    const reloaded = new SessionStore({ dir, logger: quiet });
    reloaded.load();
    assert.equal(reloaded.has('k'), false);
  } finally {
    cleanup();
  }
});
