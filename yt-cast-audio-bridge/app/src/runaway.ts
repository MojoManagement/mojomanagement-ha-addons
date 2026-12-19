import { readdirSync, readlinkSync } from 'node:fs';
import type { Logger } from './logger.ts';

/**
 * Last line of defence against a loop that eats connections, log space or CPU:
 * when a limit stays exceeded, the add-on reports itself unhealthy and gets restarted.
 */

/** Sockets the bridge needs even with no receiver: discovery, status page, lookups. */
const BASE_SOCKETS = 100;
/** A receiver uses two long polls, a Cast connection and its discovery sockets. */
const SOCKETS_PER_RECEIVER = 10;
const ERRORS_PER_MINUTE = 300;
/** Share of one CPU core. Lookups run in yt-dlp processes and do not count. */
const CPU_SHARE = 0.9;
/** How many samples in a row must exceed a limit; with 30 s samples: 90 s and 5 min. */
const SAMPLES = 3;
const CPU_SAMPLES = 10;

export interface RunawayProbes {
  countSockets: () => number;
  /** Errors logged since the start, including lines that were not written. */
  errorCount: () => number;
  /** CPU time used by this process so far. */
  cpuSeconds: () => number;
  receiverCount: () => number;
  logger: Logger;
  now?: () => number;
}

export class RunawayGuard {
  readonly #probes: RunawayProbes;
  readonly #now: () => number;
  #last: { at: number; errors: number; cpu: number };
  #strikes = { sockets: 0, errors: 0, cpu: 0 };
  #tripped = '';

  constructor(probes: RunawayProbes) {
    this.#probes = probes;
    this.#now = probes.now ?? Date.now;
    this.#last = { at: this.#now(), errors: probes.errorCount(), cpu: probes.cpuSeconds() };
  }

  /** Why the add-on is unhealthy, or an empty string. */
  get tripped(): string {
    return this.#tripped;
  }

  sample(): void {
    const current = { at: this.#now(), errors: this.#probes.errorCount(), cpu: this.#probes.cpuSeconds() };
    const seconds = (current.at - this.#last.at) / 1000;
    if (seconds <= 0) return;
    const sockets = this.#probes.countSockets();
    const socketLimit = BASE_SOCKETS + SOCKETS_PER_RECEIVER * this.#probes.receiverCount();
    const errorRate = ((current.errors - this.#last.errors) / seconds) * 60;
    const cpuShare = (current.cpu - this.#last.cpu) / seconds;
    this.#last = current;

    const strike = (count: number, exceeded: boolean): number => (exceeded ? count + 1 : 0);
    this.#strikes = {
      sockets: strike(this.#strikes.sockets, sockets > socketLimit),
      errors: strike(this.#strikes.errors, errorRate > ERRORS_PER_MINUTE),
      cpu: strike(this.#strikes.cpu, cpuShare > CPU_SHARE),
    };

    const reasons: string[] = [];
    if (this.#strikes.sockets >= SAMPLES) reasons.push(`${sockets} open sockets (limit ${socketLimit})`);
    if (this.#strikes.errors >= SAMPLES) reasons.push(`${Math.round(errorRate)} errors per minute`);
    if (this.#strikes.cpu >= CPU_SAMPLES) reasons.push(`CPU at ${Math.round(cpuShare * 100)} %`);
    const reason = reasons.join(', ');
    if (reason && !this.#tripped) this.#probes.logger.error(`Runaway detected: ${reason}. Reporting unhealthy so that the add-on is restarted`);
    this.#tripped = reason;
  }
}

/** Open sockets of this process; 0 where /proc is not available. */
export function countOpenSockets(fdDir = '/proc/self/fd'): number {
  let names: string[];
  try {
    names = readdirSync(fdDir);
  } catch {
    return 0;
  }
  let count = 0;
  for (const name of names) {
    try {
      if (readlinkSync(`${fdDir}/${name}`).startsWith('socket:')) count += 1;
    } catch {
      // Closed in the meantime.
    }
  }
  return count;
}
