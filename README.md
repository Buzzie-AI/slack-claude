# @buzzie-ai/slack-claude

Slack ↔ Claude Code bridge. Connects to Slack over Socket Mode, forwards messages to a persistent Claude Code session per thread (via [`@buzzie-ai/claude-inject`](https://www.npmjs.com/package/@buzzie-ai/claude-inject)), and posts the replies back into the same thread.

```
┌──────────┐   WebSocket    ┌──────────────────┐   stdin/stdout   ┌──────────────┐
│  Slack   │  ◄──────────►  │  slack-claude    │  ◄────────────►  │  claude -p   │
│  events  │   Socket Mode  │  (this package)  │     stream-json   │  (logged in) │
└──────────┘                └──────────────────┘                  └──────────────┘
```

One Claude session per Slack thread (or per DM channel), kept alive across follow-up messages so the conversation has memory.

## Quick start

Either export the tokens:

```bash
export SLACK_APP_TOKEN=xapp-...      # app-level token (Socket Mode)
export SLACK_BOT_TOKEN=xoxb-...      # bot OAuth token

npx @buzzie-ai/slack-claude
```

…or drop them in a `.env` file in your current directory (auto-loaded on
startup; real env vars win over file values):

```bash
cp .env.example .env   # then edit .env
npx @buzzie-ai/slack-claude
```

Use `DOTENV_CONFIG_PATH=/path/to/file` to load from a non-default location.

That's it. The bot connects, prints `⚡️ slack-claude bot online …`, and starts handling:

- **@-mentions** in any channel it's been invited to (every message — re-mention to continue)
- **Direct messages** in DMs (every message; no mention needed since there's only one bot per DM)

Pass `--follow-threads` to also reply to follow-up messages in any thread it's already in, without needing a re-mention. Default is **off** so multi-bot threads behave correctly (only the addressed bot answers).

## Requirements

- **Node ≥ 20**
- **Claude Code installed and logged in.** The `claude` CLI must be on your `PATH` and already authenticated (`claude` should run interactively without prompting for login).
- **A Slack app** with Socket Mode enabled — see [Slack app setup](#slack-app-setup) below.

## Slack app setup

One-time, ~3 minutes. From [api.slack.com/apps](https://api.slack.com/apps):

1. **Create app** → "From scratch", pick a name and workspace.
2. **Socket Mode** → toggle on. Generate an **app-level token** with the `connections:write` scope. Save the `xapp-…` token.
3. **OAuth & Permissions** → add these **bot scopes**:
   - `app_mentions:read`
   - `chat:write`
   - `channels:history`
   - `groups:history`
   - `im:history`
   - `mpim:history`
   - `im:read`
   - `reactions:read`
   - `reactions:write`
4. **Event Subscriptions** → Enable Events. Subscribe to bot events:
   - `app_mention`
   - `message.channels`
   - `message.groups`
   - `message.im`
   - `message.mpim`
5. **Install to workspace** → grab the **bot token** (`xoxb-…`).
6. Invite the bot to a channel (`/invite @your-bot`) or DM it.

## Usage

### CLI

```bash
npx @buzzie-ai/slack-claude [options]
```

Options:

| Flag | Env | Default | Notes |
|---|---|---|---|
| `--app-token <xapp-…>` | `SLACK_APP_TOKEN` | *(required)* | App-level token for Socket Mode |
| `--bot-token <xoxb-…>` | `SLACK_BOT_TOKEN` | *(required)* | Bot OAuth token |
| `--cwd <path>` |  | `process.cwd()` | Working directory passed to each Claude session |
| `--system-prompt <text>` |  | sensible default | Sent on first message of every new session |
| `--model <id\|alias>` |  |  | `opus`, `sonnet`, `haiku`, or a full model ID |
| `--permission-mode <mode>` |  |  | `acceptEdits` \| `auto` \| `bypassPermissions` \| `default` \| `dontAsk` \| `plan` |
| `--dangerously-skip-permissions` |  |  | Bypass all Claude permission prompts |
| `--tools <spec>` |  |  | `""` (none), `"default"` (all), or `"Bash,Edit,Read"` |
| `--log-level <level>` |  | `info` | `debug` \| `info` \| `warn` \| `error` \| `silent` |
| `--follow-threads` |  | off | After a mention, keep answering follow-ups in that thread without re-mention. Off by default so multi-bot threads behave correctly. |
| `--no-session-persistence` |  | off | Disable on-disk session persistence; keep thread→session mappings in memory only. A restart then forgets every conversation. |
| `-h, --help` |  |  | Print help |
| `-v, --version` |  |  | Print version |

Session persistence is also tuned via environment variables:

| Env | Default | Notes |
|---|---|---|
| `BUZZIE_HOME` | `~/.buzzie` | Directory for the session store. Sessions live in `<BUZZIE_HOME>/sessions.json` (mode `0600`). |
| `BUZZIE_SESSION_TTL_DAYS` | `30` | On startup, persisted sessions whose last activity is older than this are pruned. |

### Programmatic

```ts
import { SlackClaudeBot } from '@buzzie-ai/slack-claude';

const bot = new SlackClaudeBot({
  appToken: process.env.SLACK_APP_TOKEN!,
  botToken: process.env.SLACK_BOT_TOKEN!,
  cwd: '/path/to/repo',
  systemPrompt: 'You are a code review bot. Be terse.',
  claudeOptions: {
    model: 'sonnet',
    dangerouslySkipPermissions: true,
  },
});

await bot.start();
// ... later
await bot.stop();
```

## How it works

- Bolt opens a **Socket Mode** WebSocket — no public HTTP endpoint needed.
- For each incoming Slack event, the bot computes a **thread key**:
  - DM at top level → `dm:<channel>`
  - Anything threaded → `<channel>:<thread_ts>`
  - New @-mention → `<channel>:<message_ts>` (the reply opens the thread)
- A `ClaudeSession` (from `@buzzie-ai/claude-inject`) is created on first hit and cached under that key. Follow-up messages reuse the same persistent `claude -p` subprocess, so context carries.
- The bot adds a 👀 reaction on receipt, calls `session.send(text)`, then posts the full reply in the matching thread and removes the reaction.
- The thread key → Claude session-id mapping is also written to `<BUZZIE_HOME>/sessions.json` after every turn. On restart, the first message in a known thread does `claude -p --resume <sessionId>` instead of starting cold, so conversations survive `pm2 restart`, crashes, and host suspends. If a resume fails (e.g. the session was garbage-collected by Claude), the bot silently falls back to a fresh session and still replies. Resumes are refused when the bot's `--cwd` differs from the one the session was created under.

## Limits & gotchas

- **One in-flight turn per thread.** `ClaudeSession.send()` queues; if a user fires three messages in quick succession to the same thread, Claude answers them in order, not in parallel.
- **Sessions persist across restarts by default.** The mapping lives in `<BUZZIE_HOME>/sessions.json` and is resumed on restart. Pass `--no-session-persistence` for the old in-memory-only behavior (ephemeral runs, CI). The store holds session IDs and cwds, not message content; no cross-machine sync.
- **Slack message size cap is 40 000 chars.** Very long Claude replies will be truncated by Slack; chunking isn't done yet.
- **No streaming yet.** Replies post once Claude finishes the turn. (Open issue: stream-and-edit mode.)
- **Logging.** Default level is `info`: incoming Slack messages, Claude tool calls, outbound posts, lifecycle events. Run with `--log-level debug` to also see filtered-out events, reaction state, and Bolt internals. `--log-level silent` for cron jobs.
- **Bot-to-bot conversations are allowed.** Other bots can @-mention us, DM us, or talk to us in threads, and we treat them like any other participant. The only filter is *self* — we never respond to our own posts (matched on both our `bot_id` and our `user_id`). Slack's `bot_message` subtype messages (legacy webhook bots) are also accepted.
  - **Loop risk.** Two LLM-backed bots that both @-mention each other in their replies will keep pinging until something stops them. There's no built-in turn limit yet — if you point two slack-claude bots at each other, give Claude a system prompt that discourages outbound mentions, or kill one of the processes. A `--max-turns-per-thread` flag is on the roadmap.
- **The `claude` CLI must already be logged in.** This bridge does not handle auth.
- **Permissions in non-interactive mode.** The bot launches `claude -p` (no terminal). Anything not pre-approved in `permissions.allow` is auto-denied because Claude can't show its prompt UI. To get things working, either:
  - Add explicit allows to `.claude/settings.json` (project-level) or `~/.claude/settings.json` (user-level). Example:
    ```json
    { "permissions": { "allow": ["Bash(git:*)", "Read(*)", "Edit(*)"] } }
    ```
  - Or pass `--dangerously-skip-permissions` to bypass everything (only for trusted/sandboxed setups).
  - The bot logs which `settings.json` files it found at startup, and warns if none exist.
- **System prompt.** By default the bot does *not* pass `--system-prompt`, so Claude's built-in prompt + your `CLAUDE.md` are both honored. Pass `--system-prompt "…"` to override (this also disables CLAUDE.md, since `--system-prompt` replaces the default prompt entirely).

## License

MIT
