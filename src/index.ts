/**
 * Programmatic entry point for @buzzie-ai/slack-claude.
 *
 * Most users should use the CLI:
 *
 *   npx @buzzie-ai/slack-claude
 *
 * If you want to embed the bot in your own process — to share a Bolt App, add
 * custom handlers, or wrap session creation — import the SlackClaudeBot class
 * directly:
 *
 *   import { SlackClaudeBot } from '@buzzie-ai/slack-claude';
 *
 *   const bot = new SlackClaudeBot({
 *     appToken: process.env.SLACK_APP_TOKEN!,
 *     botToken: process.env.SLACK_BOT_TOKEN!,
 *   });
 *   await bot.start();
 */
export { SlackClaudeBot } from './bot';
export type { SlackClaudeBotOptions } from './bot';
