/**
 * Durable thread → Claude session mapping.
 *
 * The bot keeps live `ClaudeSession` subprocesses in an in-memory map, but that
 * map dies with the process. This store is the disk-backed layer behind it: it
 * remembers which `claude` session ID belongs to which Slack thread so that,
 * after a restart, the next message in a known thread can `claude -p --resume`
 * the same session instead of starting from a blank slate.
 *
 * This is the *only* module that touches disk. `bot.ts` calls `get`/`put`/
 * `delete`; everything about file layout, atomic writes, corruption recovery
 * and pruning lives here.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { Logger } from './logger';

/** One persisted Claude session, keyed by the bot's thread key. */
export interface StoredSession {
  /** Claude session UUID, captured from the `system.init` stream-json event. */
  claudeSessionId: string;
  /** The cwd this session was created under. Used to refuse cross-cwd resumes. */
  cwd: string;
  /** Epoch ms when the session was first created. */
  createdAt: number;
  /** Epoch ms of the last send. Updated on every turn; drives TTL pruning. */
  lastActivityAt: number;
  /** Number of turns sent on this session. Incremented on every send. */
  messageCount: number;
}

export interface SessionStoreOptions {
  /**
   * Directory holding `sessions.json`. Defaults to `BUZZIE_HOME` or `~/.buzzie`.
   * Mostly an injection point for tests.
   */
  dir?: string;
  /**
   * Entries whose `lastActivityAt` is older than this many days are pruned on
   * load. Defaults to `BUZZIE_SESSION_TTL_DAYS` or 30.
   */
  ttlDays?: number;
  /** Logger to use. Defaults to a fresh `info`-level logger. */
  logger?: Logger;
  /** Clock, injectable for tests. Defaults to `Date.now`. */
  now?: () => number;
}

const DEFAULT_TTL_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Resolve the storage dir: explicit > $BUZZIE_HOME > ~/.buzzie. */
function defaultDir(): string {
  const home = process.env.BUZZIE_HOME;
  if (home && home.trim()) return home;
  return path.join(os.homedir(), '.buzzie');
}

/** Resolve TTL days: explicit > $BUZZIE_SESSION_TTL_DAYS > 30. */
function defaultTtlDays(): number {
  const raw = process.env.BUZZIE_SESSION_TTL_DAYS;
  if (raw !== undefined) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_TTL_DAYS;
}

/** True if `v` has the shape of a `StoredSession`. */
function isStoredSession(v: unknown): v is StoredSession {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.claudeSessionId === 'string' &&
    typeof o.cwd === 'string' &&
    typeof o.createdAt === 'number' &&
    typeof o.lastActivityAt === 'number' &&
    typeof o.messageCount === 'number'
  );
}

export class SessionStore {
  /** Directory containing the JSON file. */
  readonly dir: string;
  /** Absolute path to `sessions.json`. */
  readonly path: string;
  private readonly tmpPath: string;
  private readonly ttlMs: number;
  private readonly log: Logger;
  private readonly now: () => number;
  private entries = new Map<string, StoredSession>();

  constructor(opts: SessionStoreOptions = {}) {
    this.dir = opts.dir ?? defaultDir();
    this.path = path.join(this.dir, 'sessions.json');
    this.tmpPath = `${this.path}.tmp`;
    this.ttlMs = (opts.ttlDays ?? defaultTtlDays()) * MS_PER_DAY;
    this.log = opts.logger ?? new Logger('info');
    this.now = opts.now ?? Date.now;
  }

  /**
   * Load `sessions.json` from disk, prune stale entries, and write the pruned
   * file back. Safe to call once on startup:
   *  - missing file → start empty, no error.
   *  - malformed file → back it up to `sessions.json.corrupt-<ts>`, start empty.
   */
  load(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.log.debug(`session no existing store at ${this.path} — starting empty`);
        this.entries = new Map();
        return;
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('top-level value is not an object');
      }
    } catch (err) {
      this.backupCorrupt(err);
      this.entries = new Map();
      return;
    }

    // Tolerate individual bad entries rather than nuking the whole file.
    const loaded = new Map<string, StoredSession>();
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (isStoredSession(value)) {
        loaded.set(key, value);
      } else {
        this.log.warn(`session entry for ${key} has unexpected shape — dropping it`);
      }
    }
    this.entries = loaded;
    this.log.debug(
      `session loaded raw entries: ${Array.from(loaded.entries())
        .map(([k, v]) => `${k}=${v.claudeSessionId}`)
        .join(', ')}`,
    );
    this.log.info(`session loaded ${loaded.size} entries from ${this.path}`);

    this.prune();
  }

  /** Drop entries older than the TTL. Writes back only if something changed. */
  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    let dropped = 0;
    for (const [key, entry] of this.entries) {
      if (entry.lastActivityAt < cutoff) {
        this.entries.delete(key);
        dropped++;
      }
    }
    if (dropped > 0) {
      this.log.info(`session pruned ${dropped} stale entries`);
      this.save();
    }
  }

  /** Look up the stored session for a thread key, if any. */
  get(key: string): StoredSession | undefined {
    return this.entries.get(key);
  }

  /** True if a session is stored for this thread key. */
  has(key: string): boolean {
    return this.entries.has(key);
  }

  /** Number of stored sessions. */
  get size(): number {
    return this.entries.size;
  }

  /** Upsert an entry and flush to disk immediately (not debounced). */
  put(key: string, entry: StoredSession): void {
    this.entries.set(key, entry);
    this.save();
  }

  /** Remove an entry and flush to disk immediately. */
  delete(key: string): void {
    if (this.entries.delete(key)) this.save();
  }

  /**
   * Atomically write the current map to disk: write a temp file with mode 0600,
   * then `rename(2)` it over the real path. A crash mid-write leaves either the
   * old complete file or the temp file — never a half-written `sessions.json`.
   */
  private save(): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const obj: Record<string, StoredSession> = {};
    for (const [key, entry] of this.entries) obj[key] = entry;
    const json = `${JSON.stringify(obj, null, 2)}\n`;
    fs.writeFileSync(this.tmpPath, json, { mode: 0o600 });
    fs.renameSync(this.tmpPath, this.path);
    this.log.debug(`session wrote ${this.entries.size} entries to ${this.path}`);
  }

  /** Move an unparseable file aside so a fresh one can be written. */
  private backupCorrupt(err: unknown): void {
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
    const backup = `${this.path}.corrupt-${stamp}`;
    try {
      fs.renameSync(this.path, backup);
      this.log.warn(`sessions.json corrupt, backed up to ${backup}`);
    } catch (renameErr) {
      // If we can't even move it aside, surface why but keep going with an
      // empty in-memory map — the next put() will overwrite it.
      this.log.warn(
        `sessions.json corrupt and could not be backed up (${
          renameErr instanceof Error ? renameErr.message : String(renameErr)
        }); starting fresh`,
      );
    }
    this.log.debug(
      `session corruption reason: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
