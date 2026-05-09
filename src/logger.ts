/**
 * Tiny structured logger for the bot.
 *
 * Why not pino/winston: this package has exactly two deps for a reason. The
 * volume is low and the shape is fixed — a 30-line console wrapper is plenty.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVELS: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
  silent: 99,
};

const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string, s: string): string => (COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = (s: string): string => c('2', s);
const cyan = (s: string): string => c('36', s);
const green = (s: string): string => c('32', s);
const yellow = (s: string): string => c('33', s);
const red = (s: string): string => c('31', s);
const magenta = (s: string): string => c('35', s);

export class Logger {
  constructor(private level: LogLevel = 'info') {}

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  private should(l: LogLevel): boolean {
    return LEVELS[l] >= LEVELS[this.level];
  }

  private ts(): string {
    return dim(new Date().toISOString().slice(11, 23));
  }

  /** Inbound from Slack. */
  inbound(msg: string): void {
    if (this.should('info')) console.log(`${this.ts()} ${cyan('←')} ${msg}`);
  }

  /** Outbound to Slack. */
  outbound(msg: string): void {
    if (this.should('info')) console.log(`${this.ts()} ${green('→')} ${msg}`);
  }

  /** Tool call by Claude. */
  tool(msg: string): void {
    if (this.should('info')) console.log(`${this.ts()} ${magenta('🔧')} ${msg}`);
  }

  /** Internal lifecycle (sessions, startup, shutdown). */
  event(msg: string): void {
    if (this.should('info')) console.log(`${this.ts()} ${dim('·')}  ${msg}`);
  }

  debug(msg: string): void {
    if (this.should('debug')) console.log(`${this.ts()} ${dim('debug')} ${dim(msg)}`);
  }

  info(msg: string): void {
    if (this.should('info')) console.log(`${this.ts()} ${msg}`);
  }

  warn(msg: string): void {
    if (this.should('warn')) console.warn(`${this.ts()} ${yellow('!')} ${msg}`);
  }

  error(msg: string, err?: unknown): void {
    if (!this.should('error')) return;
    const detail = err instanceof Error ? err.stack ?? err.message : err !== undefined ? String(err) : '';
    console.error(`${this.ts()} ${red('✖')} ${msg}${detail ? '\n' + detail : ''}`);
  }
}

/** Truncate a string to `n` chars, suffixing with `…` if cut. Single-line. */
export function preview(s: string, n = 80): string {
  const oneLine = s.replace(/\s+/g, ' ').trim();
  return oneLine.length > n ? oneLine.slice(0, n - 1) + '…' : oneLine;
}

/** Format a duration in ms as `1.23s` or `345ms`. */
export function fmtDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`;
}
