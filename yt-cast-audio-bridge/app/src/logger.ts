import { errorMessage, redactSecrets } from './util.ts';

export const LOG_LEVELS = ['ERROR', 'WARN', 'INFO', 'DEBUG'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface LogEntry {
  time: string;
  level: LogLevel;
  scope: string;
  message: string;
}

export interface Logger {
  error(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  info(message: string, detail?: unknown): void;
  debug(message: string, detail?: unknown): void;
  child(scope: string): Logger;
}

export type LogSink = (entry: LogEntry) => void;

function formatDetail(detail: unknown): string {
  if (detail === undefined) return '';
  if (detail instanceof Error) return ` (${detail.message})`;
  if (typeof detail === 'string') return ` ${detail}`;
  try {
    return ` ${JSON.stringify(detail)}`;
  } catch {
    return ` ${errorMessage(detail)}`;
  }
}

/** Keeps the most recent log lines in memory so the web UI can show them. */
export class LogBuffer {
  readonly #capacity: number;
  #entries: LogEntry[] = [];

  constructor(capacity = 300) {
    this.#capacity = capacity;
  }

  push(entry: LogEntry): void {
    this.#entries.push(entry);
    if (this.#entries.length > this.#capacity) this.#entries.splice(0, this.#entries.length - this.#capacity);
  }

  list(): LogEntry[] {
    return [...this.#entries];
  }
}

export function consoleSink(entry: LogEntry): void {
  const line = `${entry.time.slice(11, 19)} ${entry.level.padEnd(5)} [${entry.scope}] ${entry.message}\n`;
  (entry.level === 'ERROR' || entry.level === 'WARN' ? process.stderr : process.stdout).write(line);
}

/** Longest message that is written; stack traces of the libraries run to many lines. */
const MAX_MESSAGE_LENGTH = 1500;

export interface ThrottleOptions {
  windowMs?: number;
  /** Lines of the same kind written per window. */
  perKind?: number;
  /** Lines written per window altogether. */
  total?: number;
  now?: () => number;
}

/**
 * Keeps one repeating problem from flooding the log: each kind of message is
 * written a few times per window, the rest is only counted and summed up later.
 */
export function throttleSink(sink: LogSink, options: ThrottleOptions = {}): LogSink {
  const { windowMs = 60_000, perKind = 5, total = 300, now = Date.now } = options;
  const kinds = new Map<string, number>();
  let windowStart = now();
  let written = 0;
  let suppressed = 0;
  return (entry) => {
    if (now() - windowStart >= windowMs) {
      if (suppressed) sink({ time: entry.time, level: 'WARN', scope: 'bridge', message: `${suppressed} repeated log lines were left out` });
      kinds.clear();
      windowStart = now();
      written = 0;
      suppressed = 0;
    }
    // Numbers (ids, attempt counts, ports) do not make a message a different one.
    const kind = `${entry.level} ${entry.scope} ${(entry.message.split('\n', 1)[0] ?? '').replace(/\d+/g, '#').slice(0, 160)}`;
    const count = (kinds.get(kind) ?? 0) + 1;
    if (count > perKind || written >= total) {
      suppressed += 1;
      if (kinds.has(kind)) kinds.set(kind, count);
      return;
    }
    kinds.set(kind, count);
    written += 1;
    sink(entry);
  };
}

export function createLogger(options: { level: LogLevel; scope?: string; sinks?: LogSink[]; onError?: () => void }): Logger {
  const threshold = LOG_LEVELS.indexOf(options.level);
  const sinks = options.sinks ?? [consoleSink];

  const make = (scope: string): Logger => {
    const log = (level: LogLevel, message: string, detail?: unknown): void => {
      if (LOG_LEVELS.indexOf(level) > threshold) return;
      if (level === 'ERROR') options.onError?.();
      const entry: LogEntry = {
        time: new Date().toISOString(),
        level,
        scope,
        message: redactSecrets(message + formatDetail(detail)).slice(0, MAX_MESSAGE_LENGTH),
      };
      for (const sink of sinks) sink(entry);
    };
    return {
      error: (message, detail) => log('ERROR', message, detail),
      warn: (message, detail) => log('WARN', message, detail),
      info: (message, detail) => log('INFO', message, detail),
      debug: (message, detail) => log('DEBUG', message, detail),
      child: (childScope) => make(`${scope}:${childScope}`),
    };
  };
  return make(options.scope ?? 'bridge');
}

/** Logger that discards everything; handy as a default in tests. */
export const silentLogger: Logger = {
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
  child: () => silentLogger,
};
