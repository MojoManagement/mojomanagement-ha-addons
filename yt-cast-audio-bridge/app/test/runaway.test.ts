import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { createLogger, silentLogger, throttleSink, type LogEntry } from '../src/logger.ts';
import { countOpenSockets, RunawayGuard } from '../src/runaway.ts';

function setup() {
  const world = { now: 0, sockets: 20, errors: 0, cpu: 0 };
  const guard = new RunawayGuard({
    countSockets: () => world.sockets,
    errorCount: () => world.errors,
    cpuSeconds: () => world.cpu,
    receiverCount: () => 5,
    logger: silentLogger,
    now: () => world.now,
  });
  /** Advances 30 s with the given growth of errors and CPU time, then samples. */
  const tick = (times: number, errors = 0, cpu = 0): void => {
    for (let i = 0; i < times; i++) {
      world.now += 30_000;
      world.errors += errors;
      world.cpu += cpu;
      guard.sample();
    }
  };
  return { world, guard, tick };
}

test('normal operation and short bursts stay healthy', () => {
  const { world, guard, tick } = setup();
  tick(20, 2, 3);
  world.sockets = 500;
  tick(2, 5000, 30);
  world.sockets = 20;
  tick(1);
  assert.equal(guard.tripped, '');
});

test('a socket limit that stays exceeded trips the guard', () => {
  const { world, guard, tick } = setup();
  world.sockets = 150;
  tick(3);
  assert.equal(guard.tripped, '', '100 + 10 per receiver is still allowed');
  world.sockets = 151;
  tick(2);
  assert.equal(guard.tripped, '');
  tick(1);
  assert.match(guard.tripped, /151 open sockets/);
});

test('the error rate and CPU of the incident trip the guard', () => {
  const errors = setup();
  errors.tick(3, 700);
  assert.match(errors.guard.tripped, /errors per minute/);
  const cpu = setup();
  cpu.tick(9, 0, 42);
  assert.equal(cpu.guard.tripped, '');
  cpu.tick(1, 0, 42);
  assert.match(cpu.guard.tripped, /CPU at 140 %/);
});

test('open sockets of this process are counted', async () => {
  const before = countOpenSockets();
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  assert.equal(countOpenSockets(), before + 1);
  server.close();
  assert.equal(countOpenSockets('/does/not/exist'), 0);
});

test('a repeating error writes a handful of lines, and the rest is summed up', () => {
  let now = 0;
  let errors = 0;
  const lines: LogEntry[] = [];
  const logger = createLogger({
    level: 'INFO',
    sinks: [throttleSink((entry) => lines.push(entry), { now: () => now })],
    onError: () => (errors += 1),
  });
  for (let i = 0; i < 86_000; i++) logger.error(`Caught error refreshing lounge token (attempt ${i})`, 'stack '.repeat(1000));
  assert.equal(lines.length, 5);
  assert.equal(errors, 86_000, 'the health check still sees every error');
  assert.ok((lines[0]?.message.length ?? 0) <= 1500);
  now += 60_000;
  logger.info('next window');
  assert.match(lines[5]?.message ?? '', /85995 repeated log lines/);
  assert.equal(lines[6]?.message, 'next window');
});

test('many different messages are capped altogether', () => {
  const lines: LogEntry[] = [];
  const logger = createLogger({ level: 'INFO', sinks: [throttleSink((entry) => lines.push(entry), { total: 10 })] });
  for (let i = 0; i < 100; i++) logger.info(`message ${'x'.repeat(i + 1)}`);
  assert.equal(lines.length, 10);
});
