import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import type { ClaudeSession, ClaudeSessionOptions } from '@buzzie-ai/claude-inject';
import { SlackClaudeBot } from './bot';
import { SessionStore, type StoredSession } from './session-store';
import { Logger } from './logger';

const quiet = new Logger('silent');

function tmpDir(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-test-'));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

interface FakeBehavior {
  assignId?: string;
  startError?: Error;
  sendError?: Error;
  reply?: string;
}

/** Stand-in for a real ClaudeSession — never spawns a subprocess. */
class FakeSession extends EventEmitter {
  private _sessionId: string | null = null;
  constructor(
    readonly opts: ClaudeSessionOptions,
    private readonly behavior: FakeBehavior = {},
  ) {
    super();
  }
  start(): Promise<void> {
    return this.behavior.startError
      ? Promise.reject(this.behavior.startError)
      : Promise.resolve();
  }
  send(_prompt: string): Promise<string> {
    if (this.behavior.sendError) return Promise.reject(this.behavior.sendError);
    // Mimic the system.init event populating the id during the first send.
    this._sessionId = this.behavior.assignId ?? 'assigned-id';
    return Promise.resolve(this.behavior.reply ?? 'reply');
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
  get sessionId(): string | null {
    return this._sessionId;
  }
}

function asSession(s: FakeSession): ClaudeSession {
  return s as unknown as ClaudeSession;
}

/** Minimal WebClient stub recording posted messages. */
function fakeClient() {
  const posted: Array<{ channel: string; text: string; thread_ts?: string }> = [];
  const client = {
    posted,
    reactions: {
      add: async () => ({ ok: true }),
      remove: async () => ({ ok: true }),
    },
    chat: {
      postMessage: async (a: { channel: string; text: string; thread_ts?: string }) => {
        posted.push(a);
        return { ok: true };
      },
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return client as any;
}

function makeBot(
  dir: string | undefined,
  factory: (opts: ClaudeSessionOptions) => ClaudeSession,
  disableSessionPersistence = false,
): SlackClaudeBot {
  return new SlackClaudeBot({
    appToken: 'xapp-test',
    botToken: 'xoxb-test',
    logLevel: 'silent',
    sessionStoreDir: dir,
    disableSessionPersistence,
    sessionFactory: factory,
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function incoming(bot: SlackClaudeBot, args: Record<string, unknown>): Promise<void> {
  // handleIncoming is private; reach in directly so we don't need a live socket.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (bot as any).handleIncoming(args);
}

function entry(over: Partial<StoredSession> = {}): StoredSession {
  const now = Date.now();
  return {
    claudeSessionId: 'old-id',
    cwd: process.cwd(),
    createdAt: now,
    lastActivityAt: now,
    messageCount: 1,
    ...over,
  };
}

test('round-trip: a restart resumes with the persisted session id', async () => {
  const { dir, cleanup } = tmpDir();
  try {
    // First run: fresh session, store records the assigned id.
    const opts1: ClaudeSessionOptions[] = [];
    const bot1 = makeBot(dir, (o) => {
      opts1.push(o);
      return asSession(new FakeSession(o, { assignId: 'sess-1', reply: 'hi' }));
    });
    const c1 = fakeClient();
    await incoming(bot1, {
      channel: 'C1',
      ts: '100.1',
      text: 'hello',
      channelType: 'channel',
      source: 'mention',
      client: c1,
    });
    assert.equal(c1.posted.length, 1);
    assert.equal(opts1[0].resumeSessionId, undefined, 'first run should not resume');

    const store = new SessionStore({ dir, logger: quiet });
    store.load();
    assert.equal(store.get('C1:100.1')?.claudeSessionId, 'sess-1');

    // Second run = simulated restart: same dir, new in-memory map.
    const opts2: ClaudeSessionOptions[] = [];
    const bot2 = makeBot(dir, (o) => {
      opts2.push(o);
      return asSession(new FakeSession(o, { assignId: 'sess-1', reply: 'again' }));
    });
    const c2 = fakeClient();
    await incoming(bot2, {
      channel: 'C1',
      ts: '100.2',
      threadTs: '100.1',
      text: 'more',
      channelType: 'channel',
      source: 'thread',
      client: c2,
    });
    assert.equal(opts2[0].resumeSessionId, 'sess-1', 'restart should resume with stored id');
    assert.equal(c2.posted.length, 1);
    assert.equal(store.path && fs.existsSync(store.path), true);
  } finally {
    cleanup();
  }
});

test('resume failure: falls through to a fresh session and still replies', async () => {
  const { dir, cleanup } = tmpDir();
  try {
    const seed = new SessionStore({ dir, logger: quiet });
    seed.load();
    seed.put('C1:100.1', entry({ claudeSessionId: 'old-id', cwd: process.cwd() }));

    const opts: ClaudeSessionOptions[] = [];
    const bot = makeBot(dir, (o) => {
      opts.push(o);
      if (o.resumeSessionId) {
        // Resume attempt: claude can't find the session.
        return asSession(new FakeSession(o, { sendError: new Error('session not found') }));
      }
      return asSession(new FakeSession(o, { assignId: 'new-id', reply: 'fresh reply' }));
    });
    const c = fakeClient();
    await incoming(bot, {
      channel: 'C1',
      ts: '100.9',
      threadTs: '100.1',
      text: 'hi',
      channelType: 'channel',
      source: 'thread',
      client: c,
    });

    assert.equal(opts[0].resumeSessionId, 'old-id', 'first attempt resumes');
    assert.equal(opts[1]?.resumeSessionId, undefined, 'fallback is a fresh session');
    assert.equal(c.posted.length, 1, 'user still gets a reply');
    assert.equal(c.posted[0].text, 'fresh reply');

    const after = new SessionStore({ dir, logger: quiet });
    after.load();
    assert.equal(after.get('C1:100.1')?.claudeSessionId, 'new-id', 'entry replaced with new id');
  } finally {
    cleanup();
  }
});

test('cwd guard: a stored cwd mismatch refuses to resume and overwrites', async () => {
  const { dir, cleanup } = tmpDir();
  try {
    const seed = new SessionStore({ dir, logger: quiet });
    seed.load();
    seed.put('C1:100.1', entry({ claudeSessionId: 'old-id', cwd: '/somewhere/else' }));

    const opts: ClaudeSessionOptions[] = [];
    const bot = makeBot(dir, (o) => {
      opts.push(o);
      return asSession(new FakeSession(o, { assignId: 'new-id', reply: 'ok' }));
    });
    const c = fakeClient();
    await incoming(bot, {
      channel: 'C1',
      ts: '100.9',
      threadTs: '100.1',
      text: 'hi',
      channelType: 'channel',
      source: 'thread',
      client: c,
    });

    assert.equal(opts.length, 1, 'no resume attempt, just one fresh session');
    assert.equal(opts[0].resumeSessionId, undefined);
    assert.equal(c.posted.length, 1);

    const after = new SessionStore({ dir, logger: quiet });
    after.load();
    const stored = after.get('C1:100.1');
    assert.equal(stored?.claudeSessionId, 'new-id');
    assert.equal(stored?.cwd, process.cwd(), 'entry overwritten with current cwd');
  } finally {
    cleanup();
  }
});

test('--no-session-persistence: disk is never read or written', async () => {
  const { dir, cleanup } = tmpDir();
  try {
    const opts: ClaudeSessionOptions[] = [];
    const bot = makeBot(
      dir,
      (o) => {
        opts.push(o);
        return asSession(new FakeSession(o, { assignId: 'sess-x', reply: 'ok' }));
      },
      true, // disableSessionPersistence
    );
    const c = fakeClient();
    await incoming(bot, {
      channel: 'C1',
      ts: '100.1',
      text: 'hello',
      channelType: 'channel',
      source: 'mention',
      client: c,
    });
    // A second message in the same thread must NOT resume (in-memory only here,
    // but a fresh bot proves nothing is on disk).
    assert.equal(opts[0].resumeSessionId, undefined);
    assert.equal(c.posted.length, 1);
    assert.equal(fs.existsSync(path.join(dir, 'sessions.json')), false, 'no file written');

    const fresh = makeBot(
      dir,
      (o) => {
        opts.push(o);
        return asSession(new FakeSession(o, { assignId: 'sess-y', reply: 'ok2' }));
      },
      true,
    );
    const c2 = fakeClient();
    await incoming(fresh, {
      channel: 'C1',
      ts: '100.2',
      threadTs: '100.1',
      text: 'again',
      channelType: 'channel',
      source: 'thread',
      client: c2,
    });
    assert.equal(opts[1]?.resumeSessionId, undefined, 'never resumes with persistence off');
  } finally {
    cleanup();
  }
});
