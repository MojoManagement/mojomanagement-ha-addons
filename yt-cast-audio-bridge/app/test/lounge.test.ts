import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { FakeLounge } from './helpers/fake-lounge.ts';

// These tests run the real (patched) session code of yt-cast-receiver against
// fake lounge endpoints and reproduce the reconnect loop of 2026-12-19.

interface Session {
  begin(): Promise<void>;
  end(): Promise<void>;
  on(event: string, listener: (error: unknown) => void): void;
  sendMessage(message: unknown): Promise<boolean>;
}

const library = new URL('../../node_modules/yt-cast-receiver/dist/lib/', import.meta.url);
const load = async <T>(file: string): Promise<T> => (await import(new URL(file, library).href)) as T;
const { default: SessionClass } = await load<{ default: new (options: unknown) => Session }>('app/Session.js');
const { default: Message } = await load<{ default: { OnStateChange: new (...args: unknown[]) => unknown } }>('app/Message.js');
const limits = await load<{ LIMITS: Record<string, number> }>('utils/Limits.js').catch(() => null);
if (limits) Object.assign(limits.LIMITS, { requestTimeoutMs: 200, baseDelayMs: 5, maxDelayMs: 40, stableSessionMs: 60_000, stablePollMs: 60_000, maxAttempts: 4 });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// AbortSignal.timeout does not keep Node alive on its own; a running add-on has its servers for that.
let keepAlive: NodeJS.Timeout;
let lounge: FakeLounge;
let errors: number;
let terminated: unknown[];
let session: Session;

function createSession(dataStore?: unknown): Session {
  const quiet = (): void => undefined;
  const created = new SessionClass({
    screenName: 'Test',
    screenApp: 'ytcr',
    brand: 'b',
    model: 'm',
    dataStore,
    logger: { error: () => (errors += 1), warn: quiet, info: quiet, debug: quiet, setLevel: quiet },
  });
  created.on('terminate', (error) => terminated.push(error));
  return created;
}

beforeEach(() => {
  keepAlive = setInterval(() => undefined, 1000);
  lounge = new FakeLounge();
  lounge.install();
  errors = 0;
  terminated = [];
  session = createSession();
});

afterEach(async () => {
  lounge.down = true;
  await session.end().catch(() => undefined);
  lounge.restore();
  clearInterval(keepAlive);
});

/** Waits until the fake has seen no request for a while. */
async function assertQuiet(what: string): Promise<void> {
  const before = lounge.requests;
  await sleep(300);
  assert.equal(lounge.requests - before, 0, `${what}: requests went on`);
}

test('a session that failed to start stays dead and opens no connections', async () => {
  lounge.failing = ['/bc/bind'];
  const started = session.begin();
  await assert.rejects(started);
  lounge.failing = [];
  await sleep(100);
  await assertQuiet('after a failed start');
  assert.equal(lounge.openPolls, 0);
  assert.ok(errors < 10, `${errors} error lines`);
});

test('a lasting outage ends in the circuit breaker, not in a loop', async () => {
  await session.begin();
  assert.equal(lounge.openPolls, 1);
  lounge.down = true;
  lounge.cutPolls();
  await sleep(800);
  await assertQuiet('after the breaker opened');
  assert.equal(terminated.length, 1);
  assert.ok(lounge.requests < 40, `${lounge.requests} requests`);
  assert.ok(errors < 40, `${errors} error lines`);
});

test('a short outage heals with exactly one long poll', async () => {
  await session.begin();
  lounge.down = true;
  lounge.cutPolls();
  await sleep(20);
  lounge.down = false;
  await sleep(600);
  assert.equal(terminated.length, 0);
  assert.equal(lounge.openPolls, 1);
  assert.equal(lounge.maxOpenPolls, 1);
  assert.equal(await session.sendMessage(new Message.OnStateChange(null, { status: 1, position: 0, duration: 0, cpn: 'cpn' })), true);
});

test('long polls that end at once are paced and finally give up', async () => {
  lounge.dropPolls = true;
  await session.begin().catch(() => undefined);
  await sleep(1200);
  await assertQuiet('after endless short polls');
  assert.ok(lounge.requests < 100, `${lounge.requests} requests`);
  assert.equal(terminated.length, 1);
});

test('ending a session aborts the long poll and pending requests', async () => {
  await session.begin();
  lounge.hang = true;
  const sent = session.sendMessage(new Message.OnStateChange(null, { status: 1, position: 0, duration: 0, cpn: 'cpn' })).catch(() => false);
  await sleep(20);
  await session.end();
  assert.equal(await Promise.race([sent, sleep(100).then(() => 'still pending')]), false);
  assert.equal(lounge.openPolls, 0);
  await assertQuiet('after end()');
});

test('a request that is never answered times out', async () => {
  lounge.hang = true;
  const outcome = await Promise.race([session.begin().then(() => 'started', () => 'failed'), sleep(2000).then(() => 'hung')]);
  assert.equal(outcome, 'failed');
});

test('a stored screen id without a secret is replaced, and the new secret is kept', async () => {
  const stored = new Map<string, unknown>([['mdxContext.cl', { deviceId: 'device-1', screenId: 'old-screen' }]]);
  session = createSession({ get: async (key: string) => stored.get(key) ?? null, set: async (key: string, value: unknown) => void stored.set(key, value) });
  await session.begin();
  assert.equal(lounge.openPolls, 1);
  assert.deepEqual(stored.get('mdxContext.cl'), { deviceId: 'device-1', screenId: 'screen-1', screenIdSecret: 'secret-1' });
});
