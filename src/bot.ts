import { App, LogLevel as BoltLogLevel, types as slackTypes } from '@slack/bolt';
import type { WebClient } from '@slack/web-api';
import { ClaudeSession, type ClaudeSessionOptions } from '@buzzie-ai/claude-inject';
import { Logger, type LogLevel, preview, fmtDuration } from './logger';
import { SessionStore, type StoredSession } from './session-store';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

/** Factory for spawning Claude sessions. Overridable so tests can inject fakes. */
export type SessionFactory = (opts: ClaudeSessionOptions) => ClaudeSession;

/** Best-effort error message for logging. */
function msgOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type GenericMessageEvent = slackTypes.GenericMessageEvent;

export interface SlackClaudeBotOptions {
  /** Slack app-level token (xapp-...). Required for Socket Mode. */
  appToken: string;
  /** Slack bot OAuth token (xoxb-...). */
  botToken: string;
  /**
   * Options forwarded to every ClaudeSession spawned by the bot.
   * `cwd`, `systemPrompt`, `model`, `dangerouslySkipPermissions`, etc.
   * `cwd` defaults to process.cwd().
   */
  claudeOptions?: ClaudeSessionOptions;
  /** Override the working dir passed to ClaudeSession. Convenience for the CLI. */
  cwd?: string;
  /** Override the system prompt. Convenience for the CLI. */
  systemPrompt?: string;
  /**
   * Console log level for this bot (`debug` | `info` | `warn` | `error` | `silent`).
   * Defaults to `info`. Bolt's internal logger is kept at WARN regardless to avoid
   * noise; flip to `debug` to see Bolt internals as well.
   */
  logLevel?: LogLevel;
  /**
   * If true, once we've been @-mentioned in a thread we'll continue replying
   * to subsequent messages in that thread without needing to be re-mentioned.
   *
   * Default `false`: in channels we *only* reply when explicitly @-mentioned.
   * That makes multi-bot threads behave correctly — only the addressed bot
   * answers — at the cost of slightly more typing in single-bot threads.
   *
   * DMs always reply regardless; this option only affects channel threads.
   */
  followThreads?: boolean;
  /**
   * If true, disable on-disk session persistence entirely and keep the legacy
   * in-memory-only behavior. Process restarts will forget every thread. Useful
   * for ephemeral runs and CI. Default `false` — sessions persist to disk.
   */
  disableSessionPersistence?: boolean;
  /**
   * Override the `${BUZZIE_HOME:-~/.buzzie}` directory where `sessions.json`
   * lives. Mostly an injection point for tests.
   */
  sessionStoreDir?: string;
  /**
   * Override the Claude session factory. Defaults to `new ClaudeSession(opts)`.
   * Tests inject fakes through this so they never spawn a real `claude`.
   */
  sessionFactory?: SessionFactory;
}

/**
 * Why this is `undefined` and not a string default:
 *
 * Claude Code's `--system-prompt` flag *replaces* the built-in system prompt,
 * which is where `CLAUDE.md` loading and most project-aware behavior lives.
 * If we set a default here, every spawned session loses access to the user's
 * `CLAUDE.md`, project skills, and the like. So by default we pass nothing
 * and let `claude` behave as it would in a normal interactive session.
 *
 * If you want a Slack-flavored hint, put it in `CLAUDE.md` (or pass
 * `--system-prompt` explicitly).
 */
const DEFAULT_SYSTEM_PROMPT: string | undefined = undefined;

/**
 * Bridges a Slack workspace to Claude Code over Socket Mode.
 *
 * One ClaudeSession is spawned per Slack thread (or per DM channel for non-threaded DMs)
 * and kept alive across follow-up messages so context is preserved.
 */
export class SlackClaudeBot {
  /**
   * The Bolt app. Created lazily in `start()` rather than the constructor:
   * constructing it with `socketMode: true` immediately opens a websocket and
   * authenticates, which we don't want until the caller actually starts the bot
   * (and which lets tests drive `handleIncoming` without a live connection).
   */
  private app: App | null = null;
  private readonly opts: SlackClaudeBotOptions;
  /** Live Claude subprocesses, keyed by thread key. Lost on restart. */
  private readonly sessions = new Map<string, ClaudeSession>();
  /** Durable thread → session-id store. `null` when persistence is disabled. */
  private readonly store: SessionStore | null;
  /** How we spawn Claude sessions. Overridable for tests. */
  private readonly sessionFactory: SessionFactory;
  /** Resolved working directory passed to every Claude session. */
  private readonly cwd: string;
  private readonly log: Logger;
  /** Our bot's user account ID (e.g. U0B28GW…). `auth.test` -> `user_id`. */
  private botUserId: string | null = null;
  /** Our bot integration's bot_id (e.g. B0123ABC…). `auth.test` -> `bot_id`. */
  private ourBotId: string | null = null;
  private started = false;

  constructor(opts: SlackClaudeBotOptions) {
    if (!opts.appToken) throw new Error('SlackClaudeBot: appToken is required (xapp-...)');
    if (!opts.botToken) throw new Error('SlackClaudeBot: botToken is required (xoxb-...)');
    this.opts = opts;
    this.log = new Logger(opts.logLevel ?? 'info');
    this.sessionFactory = opts.sessionFactory ?? ((o) => new ClaudeSession(o));

    // Resolve the Claude cwd once. Reused for spawning sessions, the resume
    // cwd guard, and the `cwd` we persist alongside each session id.
    const co = opts.claudeOptions ?? {};
    this.cwd = path.resolve(opts.cwd ?? co.cwd ?? process.cwd());

    // Stand up the durable store and load it now so resume metadata is ready
    // before the first event arrives. Disabled → stay purely in-memory.
    if (opts.disableSessionPersistence) {
      this.store = null;
    } else {
      this.store = new SessionStore({ dir: opts.sessionStoreDir, logger: this.log });
      this.store.load();
    }

  }

  /** Connect to Slack and start receiving events. Resolves once the socket is up. */
  async start(): Promise<void> {
    if (this.started) return;
    this.logClaudeEnvironment();

    this.app = new App({
      token: this.opts.botToken,
      appToken: this.opts.appToken,
      socketMode: true,
      // Bolt's INFO is chatty (every event ack, every reconnect). Keep it WARN
      // unless the user asked for debug.
      logLevel: this.opts.logLevel === 'debug' ? BoltLogLevel.DEBUG : BoltLogLevel.WARN,
    });
    const app = this.app;
    this.registerHandlers(app);

    this.log.event('starting Bolt Socket Mode connection…');
    await app.start();

    // Resolve the bot's identifiers so we can strip self-mentions and ignore
    // our own posts. We need both: the user_id is what shows up on regular
    // messages we post, the bot_id is what shows up on `bot_message`-subtype
    // posts and lets us match self even if Slack omits the user field.
    const auth = await app.client.auth.test({ token: this.opts.botToken });
    this.botUserId = (auth.user_id as string | undefined) ?? null;
    this.ourBotId = (auth.bot_id as string | undefined) ?? null;

    this.started = true;
    this.log.info(
      `⚡️ slack-claude online as @${auth.user ?? 'unknown'} (user=${this.botUserId ?? '?'}, bot=${this.ourBotId ?? '?'}) in workspace ${auth.team ?? '?'} — listening`,
    );
  }

  /** Disconnect from Slack and close every Claude session. */
  async stop(): Promise<void> {
    this.log.event(`shutting down — closing ${this.sessions.size} Claude session(s)`);
    const closing = Array.from(this.sessions.values()).map((s) =>
      s.close().catch((err) => this.log.error('error closing Claude session', err)),
    );
    this.sessions.clear();
    await Promise.all(closing);
    if (this.started && this.app) {
      await this.app.stop();
      this.started = false;
    }
    this.log.event('shutdown complete');
  }

  // ─────────────────────────────────────────────────────────────────────────
  // internals
  // ─────────────────────────────────────────────────────────────────────────

  private registerHandlers(app: App): void {
    // Direct @-mentions in channels the bot is invited to.
    app.event('app_mention', async ({ event, client }) => {
      try {
        // Self-filter only: never respond to our own posts. Other bots are
        // treated as first-class participants — they can mention us and we'll
        // reply just like we would to a human.
        if (this.isSelf(event.bot_id, event.user)) {
          this.log.debug('skip app_mention from self');
          return;
        }

        await this.handleIncoming({
          channel: event.channel,
          ts: event.ts,
          threadTs: event.thread_ts,
          text: event.text ?? '',
          user: event.user ?? event.bot_id,
          channelType: 'channel',
          source: 'mention',
          client,
        });
      } catch (err) {
        this.log.error('app_mention handler crashed', err);
      }
    });

    // Every message event: DMs, threads, channels.
    // We filter inside the handler to decide whether to actually respond.
    app.message(async ({ message, client }) => {
      try {
        // Allow regular user messages and `bot_message`-subtype posts (legacy
        // webhook bots, app-installed integrations). Skip system events like
        // channel_join, message_changed, file_share, etc.
        if (message.subtype !== undefined && message.subtype !== 'bot_message') {
          this.log.debug(`skip message subtype=${message.subtype}`);
          return;
        }

        // Both GenericMessageEvent and BotMessageEvent expose these fields.
        const m = message as GenericMessageEvent & {
          bot_id?: string;
          user?: string;
          channel_type?: string;
        };

        // Self-filter: skip our own posts. Other bots fall through to the
        // normal DM / thread / mention routing below.
        if (this.isSelf(m.bot_id, m.user)) {
          this.log.debug('skip message from self');
          return;
        }

        const isDm = m.channel_type === 'im';
        // A thread is "known" if we have a live session for it OR a persisted
        // one from before a restart — that's what lets --follow-threads survive
        // a restart without needing a fresh @-mention.
        const threadKey =
          m.thread_ts !== undefined ? this.threadKey(m.channel, m.thread_ts, false) : null;
        const inExistingThread =
          threadKey !== null &&
          (this.sessions.has(threadKey) || (this.store?.has(threadKey) ?? false));
        const mentionsBot =
          this.botUserId !== null && (m.text ?? '').includes(`<@${this.botUserId}>`);

        // Skip messages that app_mention will already handle.
        if (mentionsBot) {
          this.log.debug('skip message — will be handled by app_mention');
          return;
        }
        // DMs: always reply (only one bot per DM by construction).
        // Channels: reply only if (a) we were mentioned (handled above), or
        // (b) the user opted into thread follow-up mode AND we already have a
        // session for this thread. Default behavior is mention-only — that's
        // multi-bot safe.
        if (!isDm) {
          if (!this.opts.followThreads || !inExistingThread) {
            this.log.debug(
              `skip channel message — no mention${this.opts.followThreads ? ' and no active thread session' : ' (followThreads=false)'}`,
            );
            return;
          }
        }

        await this.handleIncoming({
          channel: m.channel,
          ts: m.ts,
          threadTs: m.thread_ts,
          text: m.text ?? '',
          user: m.user ?? m.bot_id,
          channelType: isDm ? 'im' : 'channel',
          source: isDm ? 'dm' : 'thread',
          client,
        });
      } catch (err) {
        this.log.error('message handler crashed', err);
      }
    });

    app.error(async (err) => {
      this.log.error('Bolt error', err);
    });
  }

  /**
   * Log a one-time diagnostic of where Claude Code will be looking for
   * settings, what flags we're passing, and which auth/permission knobs are
   * active. This is the first place to look when "claude is not doing
   * something it's supposed to be allowed to do".
   *
   * Walks up from `cwd` looking for `.claude/settings.json` (the same way
   * Claude Code does), and also checks the user-level `~/.claude/settings.json`.
   */
  private logClaudeEnvironment(): void {
    const co = this.opts.claudeOptions ?? {};
    const cwd = path.resolve(this.opts.cwd ?? co.cwd ?? process.cwd());

    this.log.event(`Claude cwd: ${cwd}`);

    // Project-level settings: walk up to find .claude/settings.json. Then
    // also check the user-level location explicitly (in case cwd is outside
    // the user's home tree, e.g. /tmp or /var). Use a Set to dedupe — the
    // walk-up already hits ~/.claude when cwd is under $HOME.
    const seen = new Set<string>();
    const found: string[] = [];
    const tryAdd = (p: string): void => {
      if (!fs.existsSync(p)) return;
      const abs = path.resolve(p);
      if (seen.has(abs)) return;
      seen.add(abs);
      found.push(abs);
    };

    let dir = cwd;
    while (true) {
      for (const f of ['settings.json', 'settings.local.json']) {
        tryAdd(path.join(dir, '.claude', f));
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    tryAdd(path.join(os.homedir(), '.claude', 'settings.json'));
    tryAdd(path.join(os.homedir(), '.claude', 'settings.local.json'));

    if (found.length === 0) {
      this.log.warn(
        `no .claude/settings.json found in ${cwd} (or any ancestor) or in ${os.homedir()}/.claude/. ` +
          'Claude Code will use built-in defaults. Add a settings.json with `permissions.allow` to pre-approve tool use, ' +
          'or pass --dangerously-skip-permissions to bypass prompts entirely.',
      );
    } else {
      for (const p of found) this.log.event(`settings: ${p}`);
    }

    // Surface the effective options that actually shape Claude's behaviour.
    const effective = {
      cwd,
      model: co.model ?? '(claude default)',
      permissionMode: co.permissionMode ?? '(claude default)',
      dangerouslySkipPermissions: co.dangerouslySkipPermissions === true,
      tools: co.tools ?? '(claude default)',
      allowedTools: co.allowedTools,
      disallowedTools: co.disallowedTools,
      systemPromptOverride:
        (this.opts.systemPrompt ?? co.systemPrompt) !== undefined
          ? '(set — overrides CLAUDE.md and Claude\'s default system prompt)'
          : '(none — CLAUDE.md and defaults preserved)',
    };
    this.log.event(`Claude effective options: ${JSON.stringify(effective)}`);

    if (co.dangerouslySkipPermissions !== true && co.permissionMode === undefined) {
      this.log.event(
        'note: in non-interactive mode, anything not pre-allowed in settings.json is auto-denied (no prompt UI). ' +
          'If Claude refuses an action you expect to work, add it to `permissions.allow` or pass --dangerously-skip-permissions.',
      );
    }
  }

  /**
   * True if the given message identifiers belong to *this* bot (so we should
   * not respond to it). Other bots are explicitly NOT self — they're treated
   * like any other participant.
   */
  private isSelf(bot_id?: string, user?: string): boolean {
    if (this.ourBotId && bot_id === this.ourBotId) return true;
    if (this.botUserId && user === this.botUserId) return true;
    return false;
  }

  private async handleIncoming(args: {
    channel: string;
    ts: string;
    threadTs?: string;
    text: string;
    user?: string;
    channelType: 'im' | 'channel';
    source: 'mention' | 'dm' | 'thread';
    client: WebClient;
  }): Promise<void> {
    const { channel, ts, threadTs, text, user, channelType, source, client } = args;

    const isDm = channelType === 'im';
    const replyThreadTs = threadTs ?? (isDm ? undefined : ts);
    const sessionKey = this.threadKey(channel, threadTs ?? ts, isDm && !threadTs);

    const cleaned = this.cleanText(text);
    if (!cleaned) {
      this.log.debug(`empty message after mention strip — ignored (${sessionKey})`);
      return;
    }

    this.log.inbound(
      `${source} ${user ?? '?'}@${channel} [${sessionKey}]: ${preview(cleaned, 100)}`,
    );

    // 👀 reaction so the user knows we received it.
    let reactionAdded = false;
    try {
      await client.reactions.add({ channel, timestamp: ts, name: 'eyes' });
      reactionAdded = true;
      this.log.debug(`reaction +eyes ${channel}:${ts}`);
    } catch (err) {
      this.log.debug(`reaction +eyes failed (continuing): ${err instanceof Error ? err.message : err}`);
    }

    // Post an error back to Slack and flip the 👀 to ❌. Shared by every
    // failure path below.
    const fail = async (logMsg: string, err: unknown): Promise<void> => {
      this.log.error(logMsg, err);
      await this.postError(client, channel, replyThreadTs, err);
      if (reactionAdded) await this.swapReaction(client, channel, ts, 'eyes', 'x');
    };

    const startedAt = Date.now();
    let reply: string;

    const live = this.sessions.get(sessionKey);
    if (live) {
      // Warm path: an in-process session already exists for this thread.
      this.log.debug(`reusing session [${sessionKey}]`);
      try {
        reply = await live.send(cleaned);
      } catch (err) {
        await fail(`Claude send() failed [${sessionKey}]`, err);
        return;
      }
      this.recordTurn(sessionKey, live, false, false);
    } else {
      // Cold path: nothing live for this key. Resume from disk if we have an
      // entry for it; otherwise spawn a fresh session.
      const built = this.buildSession(sessionKey);
      let session = built.session;
      let resuming = built.resumeId !== null;
      this.sessions.set(sessionKey, session);

      // start() — a bad --resume can make claude exit during startup.
      try {
        await session.start();
      } catch (err) {
        this.sessions.delete(sessionKey);
        await session.close().catch(() => {});
        if (resuming) {
          this.log.warn(`session resume failed for ${sessionKey}, starting fresh: ${msgOf(err)}`);
          session = this.createSession(sessionKey);
          resuming = false;
          this.sessions.set(sessionKey, session);
          try {
            await session.start();
          } catch (err2) {
            this.sessions.delete(sessionKey);
            await session.close().catch(() => {});
            await fail(`failed to start Claude session [${sessionKey}]`, err2);
            return;
          }
        } else {
          await fail(`failed to start Claude session [${sessionKey}]`, err);
          return;
        }
      }

      // send() — most resume failures ("session not found") surface here, not
      // at start(). Fall through to a fresh session and retry once so the user
      // still gets a reply.
      try {
        reply = await session.send(cleaned);
      } catch (err) {
        this.sessions.delete(sessionKey);
        await session.close().catch(() => {});
        if (resuming) {
          this.log.warn(`session resume failed for ${sessionKey}, starting fresh: ${msgOf(err)}`);
          session = this.createSession(sessionKey);
          resuming = false;
          this.sessions.set(sessionKey, session);
          try {
            await session.start();
            reply = await session.send(cleaned);
          } catch (err2) {
            this.sessions.delete(sessionKey);
            await session.close().catch(() => {});
            await fail(`Claude send() failed [${sessionKey}]`, err2);
            return;
          }
        } else {
          // Fresh session's first send failed — the subprocess is likely dead.
          this.log.event(`session [${sessionKey}] dropped after first-send failure`);
          await fail(`Claude send() failed [${sessionKey}]`, err);
          return;
        }
      }
      this.recordTurn(sessionKey, session, true, resuming);
    }

    const elapsed = Date.now() - startedAt;

    const text_out = this.sanitizeOutbound(reply.trim()) || '_(Claude returned an empty response.)_';
    try {
      await client.chat.postMessage({
        channel,
        thread_ts: replyThreadTs,
        text: text_out,
        // `parse: 'none'` is the modern default but be explicit — never let Slack
        // auto-link plain "@arvind" text in Claude's reply into a real mention.
        parse: 'none',
        link_names: false,
      });
      this.log.outbound(
        `posted to ${channel} (thread=${replyThreadTs ?? 'top-level'}) ${reply.length}ch in ${fmtDuration(elapsed)}`,
      );
    } catch (err) {
      this.log.error(`chat.postMessage failed [${sessionKey}]`, err);
    } finally {
      if (reactionAdded) {
        await client.reactions
          .remove({ channel, timestamp: ts, name: 'eyes' })
          .catch((err) =>
            this.log.debug(`reaction -eyes failed: ${err instanceof Error ? err.message : err}`),
          );
      }
    }
  }

  /**
   * Decide how to bring up a session for a cold thread key: resume the
   * persisted session when we have one for the current cwd, otherwise spawn a
   * fresh one. The cwd guard refuses to resume a session created under a
   * different working directory — those file paths and context wouldn't line up.
   */
  private buildSession(sessionKey: string): {
    session: ClaudeSession;
    resumeId: string | null;
  } {
    const stored = this.store?.get(sessionKey);
    if (stored) {
      if (stored.cwd !== this.cwd) {
        this.log.warn(
          `cwd changed for ${sessionKey} (was ${stored.cwd} now ${this.cwd}), starting fresh`,
        );
        return { session: this.createSession(sessionKey), resumeId: null };
      }
      return {
        session: this.createSession(sessionKey, stored.claudeSessionId),
        resumeId: stored.claudeSessionId,
      };
    }
    return { session: this.createSession(sessionKey), resumeId: null };
  }

  /**
   * Persist the outcome of a successful turn. Captures the current Claude
   * session id (re-read every turn so it self-heals if claude forks the id on
   * resume), bumps `lastActivityAt`/`messageCount`, and flushes immediately —
   * process kills are the whole reason this store exists.
   *
   * `firstTurn` is true on the first turn of a cold session (drives the
   * created/resumed log line). `wasResume` reflects the *final* state: false if
   * a resume attempt fell back to a fresh session.
   */
  private recordTurn(
    sessionKey: string,
    session: ClaudeSession,
    firstTurn: boolean,
    wasResume: boolean,
  ): void {
    if (!this.store) return;
    const id = session.sessionId;
    if (!id) {
      this.log.debug(`no claude session id captured for ${sessionKey}; not persisting this turn`);
      return;
    }
    // A turn "continues" prior history on warm reuse or a successful resume.
    const continued = !firstTurn || wasResume;
    const base = continued ? this.store.get(sessionKey) : undefined;
    const now = Date.now();
    const entry: StoredSession = {
      claudeSessionId: id,
      cwd: this.cwd,
      createdAt: base?.createdAt ?? now,
      lastActivityAt: now,
      messageCount: (base?.messageCount ?? 0) + 1,
    };
    this.store.put(sessionKey, entry);
    if (firstTurn) {
      if (wasResume) {
        this.log.info(
          `session resumed ${sessionKey} (id=${id.slice(0, 8)}, msgs=${entry.messageCount})`,
        );
      } else {
        this.log.info(`session created ${sessionKey}`);
      }
    }
  }

  private createSession(sessionKey: string, resumeSessionId?: string): ClaudeSession {
    const co = this.opts.claudeOptions ?? {};
    // Build options carefully: only include `systemPrompt` if explicitly set.
    // Passing `undefined` would still cause the spread below to override
    // anything in `co`, but more importantly we want claude-inject to skip
    // the `--system-prompt` flag entirely so CLAUDE.md and the built-in
    // system prompt remain in effect.
    const sessionOptions: ClaudeSessionOptions = {
      ...co,
      cwd: this.cwd,
    };
    // On resume, claude ignores --system-prompt anyway, so skip it entirely and
    // let the prior session's context stand.
    if (resumeSessionId !== undefined) {
      sessionOptions.resumeSessionId = resumeSessionId;
      delete sessionOptions.systemPrompt;
    } else {
      const sp = this.opts.systemPrompt ?? co.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
      if (sp !== undefined) {
        sessionOptions.systemPrompt = sp;
      } else {
        delete sessionOptions.systemPrompt;
      }
    }
    const session = this.sessionFactory(sessionOptions);

    // Surface what Claude is doing turn-by-turn.
    session.on('tool_use', ({ name, input }) => {
      const inputStr = preview(JSON.stringify(input ?? {}), 120);
      this.log.tool(`[${sessionKey}] ${name} ${inputStr}`);
    });
    session.on('tool_result', ({ isError }) => {
      if (isError) this.log.warn(`[${sessionKey}] tool returned error`);
    });
    session.on('result', ({ isError, sessionId }) => {
      if (isError) this.log.warn(`[${sessionKey}] turn finished with error (claude session ${sessionId})`);
      else this.log.debug(`[${sessionKey}] turn finished (claude session ${sessionId})`);
    });
    session.on('error', (err) => this.log.error(`[${sessionKey}] subprocess error`, err));
    session.on('exit', ({ code }) => {
      this.log.event(`[${sessionKey}] claude subprocess exited (code=${code})`);
    });

    return session;
  }

  private threadKey(channel: string, anchor: string, isDmRoot: boolean): string {
    return isDmRoot ? `dm:${channel}` : `${channel}:${anchor}`;
  }

  /**
   * Neutralize broadcast mentions in Claude's reply before posting.
   *
   * `<!channel>`, `<!here>`, `<!everyone>` are Slack's markup for the
   * @channel/@here/@everyone broadcasts — they ping every member of the
   * channel/workspace. Claude has no legitimate need to emit them, and an
   * accidental hallucination would spam thousands of people. Replace with
   * plain text so the user can still see what Claude tried to say.
   *
   * User-targeted `<@U12345>` mentions are left intact: Claude may have a
   * legitimate reason to ping a specific person. The inbound `app_mention`
   * filter and the `bot_id` check in the message handler stop bot-to-bot
   * loops independently of this.
   */
  private sanitizeOutbound(text: string): string {
    return text
      .replace(/<!channel>/g, '@channel')
      .replace(/<!here>/g, '@here')
      .replace(/<!everyone>/g, '@everyone')
      // `<!subteam^Sxxxx>` is the markup for @-mentioning a user group.
      // Same logic — silence broadcasts.
      .replace(/<!subteam\^[A-Z0-9]+(?:\|[^>]+)?>/g, (m) => {
        const label = m.match(/\|([^>]+)>/)?.[1];
        return label ? `@${label}` : '@usergroup';
      });
  }

  /** Strip leading bot mention and trim. Slack delivers mentions as `<@U12345>`. */
  private cleanText(text: string): string {
    let out = text;
    if (this.botUserId) {
      const mention = new RegExp(`<@${this.botUserId}>`, 'g');
      out = out.replace(mention, '');
    }
    return out.trim();
  }

  private async swapReaction(
    client: WebClient,
    channel: string,
    ts: string,
    from: string,
    to: string,
  ): Promise<void> {
    await client.reactions.remove({ channel, timestamp: ts, name: from }).catch(() => {});
    await client.reactions.add({ channel, timestamp: ts, name: to }).catch(() => {});
  }

  private async postError(
    client: WebClient,
    channel: string,
    thread_ts: string | undefined,
    err: unknown,
  ): Promise<void> {
    const msg = err instanceof Error ? err.message : String(err);
    await client.chat
      .postMessage({
        channel,
        thread_ts,
        text: `:warning: Claude failed to respond: \`${msg}\``,
      })
      .catch((postErr: unknown) => this.log.error('failed to post error message back to Slack', postErr));
  }
}
