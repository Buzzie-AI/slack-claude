#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PermissionMode } from '@buzzie-ai/claude-inject';
import { SlackClaudeBot } from './bot';
import type { LogLevel } from './logger';

/**
 * Auto-load `.env` from the cwd before reading process.env.
 *
 * Uses Node's built-in `process.loadEnvFile()` (stable in 20.12+; experimental
 * in 20.6+). Falls back to a tiny manual parser on older Node so we don't have
 * to bump the engines field or pull in dotenv.
 *
 * Honours $DOTENV_CONFIG_PATH if set, otherwise looks for `<cwd>/.env`.
 * Real environment variables always win over the file (we never overwrite).
 */
function loadEnvFileIfPresent(): void {
  const envPath = process.env.DOTENV_CONFIG_PATH ?? path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;

  const loader = (process as unknown as { loadEnvFile?: (p?: string) => void }).loadEnvFile;
  if (typeof loader === 'function') {
    try {
      loader(envPath);
      return;
    } catch {
      // Fall through to the manual parser.
    }
  }

  // Minimal KEY=VALUE parser for older Node. Skips comments and blanks; does
  // not handle multi-line values or shell expansion — keep .env files simple.
  const text = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key || key in process.env) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

const HELP = `
slack-claude — Slack ↔ Claude Code bridge (Socket Mode)

Usage:
  npx @buzzie-ai/slack-claude [options]

Required (env, .env file, or flag):
  SLACK_APP_TOKEN, --app-token <xapp-...>     Slack app-level token (Socket Mode)
  SLACK_BOT_TOKEN, --bot-token <xoxb-...>     Slack bot OAuth token

A .env file in the current directory is loaded automatically. Real environment
variables take precedence over .env values. Set DOTENV_CONFIG_PATH to point
at a different file.

Optional:
  --cwd <path>               Working directory for Claude Code (default: cwd)
  --system-prompt <text>     System prompt sent to each new Claude session
  --model <id|alias>         Claude model: opus | sonnet | haiku | full ID
  --permission-mode <mode>   acceptEdits | auto | bypassPermissions | default | dontAsk | plan
  --dangerously-skip-permissions
                             Skip permission prompts in Claude Code
  --tools <spec>             "" (none), "default" (all), or "Bash,Edit,Read"
  --log-level <level>        debug | info | warn | error | silent  (default: info)
  --follow-threads           After being mentioned in a thread, keep replying
                             to messages in that thread without re-mention.
                             Default OFF — channels require explicit @-mention
                             every time. DMs always reply regardless of this.
  --no-session-persistence   Disable on-disk session persistence. The bot keeps
                             thread→session mappings in memory only, so a restart
                             forgets every conversation. Default OFF (sessions
                             persist and resume across restarts).
  -h, --help                 Show this help
  -v, --version              Show version

Session persistence (env):
  BUZZIE_HOME                Directory for the session store (default: ~/.buzzie).
                             Sessions are written to <BUZZIE_HOME>/sessions.json.
  BUZZIE_SESSION_TTL_DAYS    Drop persisted sessions older than this many days on
                             startup (default: 30).

Slack app setup (one-time):
  1. Create a Slack app at https://api.slack.com/apps
  2. Enable Socket Mode → generate an app-level token (xapp-...) with connections:write
  3. OAuth & Permissions → bot scopes:
       app_mentions:read, chat:write, channels:history, groups:history,
       im:history, mpim:history, im:read, reactions:read, reactions:write
  4. Event Subscriptions → subscribe to bot events:
       app_mention, message.channels, message.groups, message.im, message.mpim
  5. Install the app to your workspace, copy the bot token (xoxb-...)
  6. Export tokens, then:  npx @buzzie-ai/slack-claude

Claude Code must already be installed and authenticated on this machine
(the \`claude\` CLI must be on PATH).
`.trim();

interface CliArgs {
  appToken?: string;
  botToken?: string;
  cwd?: string;
  systemPrompt?: string;
  model?: string;
  permissionMode?: string;
  dangerouslySkipPermissions?: boolean;
  tools?: string;
  logLevel?: string;
  followThreads?: boolean;
  disableSessionPersistence?: boolean;
}

function parseArgs(argv: string[]): CliArgs | { help: true } | { version: true } {
  const out: CliArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = (): string => {
      const v = argv[++i];
      if (v === undefined) {
        console.error(`Missing value for ${a}`);
        process.exit(2);
      }
      return v;
    };
    switch (a) {
      case '-h':
      case '--help':
        return { help: true };
      case '-v':
      case '--version':
        return { version: true };
      case '--app-token':
        out.appToken = next();
        break;
      case '--bot-token':
        out.botToken = next();
        break;
      case '--cwd':
        out.cwd = next();
        break;
      case '--system-prompt':
        out.systemPrompt = next();
        break;
      case '--model':
        out.model = next();
        break;
      case '--permission-mode':
        out.permissionMode = next();
        break;
      case '--dangerously-skip-permissions':
        out.dangerouslySkipPermissions = true;
        break;
      case '--tools':
        out.tools = next();
        break;
      case '--log-level':
        out.logLevel = next();
        break;
      case '--follow-threads':
        out.followThreads = true;
        break;
      case '--no-session-persistence':
        out.disableSessionPersistence = true;
        break;
      default:
        console.error(`Unknown option: ${a}`);
        console.error('Run with --help for usage.');
        process.exit(2);
    }
  }
  return out;
}

function resolveLogLevel(s: string | undefined): LogLevel | undefined {
  if (!s) return undefined;
  const v = s.toLowerCase();
  if (v === 'debug' || v === 'info' || v === 'warn' || v === 'error' || v === 'silent') {
    return v;
  }
  if (v === 'warning') return 'warn';
  console.error(`Unknown log level: ${s}`);
  process.exit(2);
}

async function main(): Promise<void> {
  loadEnvFileIfPresent();

  const parsed = parseArgs(process.argv.slice(2));

  if ('help' in parsed) {
    console.log(HELP);
    return;
  }
  if ('version' in parsed) {
    // Read package.json without bundling it into the build output.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require('../package.json') as { version: string };
    console.log(pkg.version);
    return;
  }

  const appToken = parsed.appToken ?? process.env.SLACK_APP_TOKEN;
  const botToken = parsed.botToken ?? process.env.SLACK_BOT_TOKEN;

  if (!appToken || !botToken) {
    console.error('Error: SLACK_APP_TOKEN and SLACK_BOT_TOKEN must be set (env or --app-token/--bot-token).\n');
    console.error(HELP);
    process.exit(1);
  }
  if (!appToken.startsWith('xapp-')) {
    console.error('Warning: SLACK_APP_TOKEN should start with "xapp-" (app-level token for Socket Mode).');
  }
  if (!botToken.startsWith('xoxb-')) {
    console.error('Warning: SLACK_BOT_TOKEN should start with "xoxb-" (bot OAuth token).');
  }

  const claudeOptions: Record<string, unknown> = {};
  if (parsed.model) claudeOptions.model = parsed.model;
  if (parsed.permissionMode) claudeOptions.permissionMode = parsed.permissionMode as PermissionMode;
  if (parsed.dangerouslySkipPermissions) claudeOptions.dangerouslySkipPermissions = true;
  if (parsed.tools !== undefined) claudeOptions.tools = parsed.tools;

  const bot = new SlackClaudeBot({
    appToken,
    botToken,
    cwd: parsed.cwd,
    systemPrompt: parsed.systemPrompt,
    claudeOptions: claudeOptions as any,
    logLevel: resolveLogLevel(parsed.logLevel),
    followThreads: parsed.followThreads ?? false,
    disableSessionPersistence: parsed.disableSessionPersistence ?? false,
  });

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`\nReceived ${signal}, shutting down…`);
    try {
      await bot.stop();
    } catch (err) {
      console.error('Error during shutdown:', err);
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await bot.start();
  console.log('Listening for Slack events. Press Ctrl+C to stop.');
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
