// In-process stand-in for YouTube's lounge endpoints: replaces global fetch and
// keeps count of requests and of long-poll connections that are still open.

export class FakeLounge {
  requests = 0;
  openPolls = 0;
  maxOpenPolls = 0;
  /** While true every request fails like a lost network. */
  down = false;
  /** Endpoints (substring of the URL) that fail although the network is up. */
  failing: string[] = [];
  /** Ends each long poll right away, as a confused server would. */
  dropPolls = false;
  /** Requests that are never answered until aborted. */
  hang = false;
  #polls = new Set<ReadableStreamDefaultController<Uint8Array>>();
  #original: typeof fetch | null = null;

  install(): void {
    this.#original = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => this.#handle(String(input), init)) as typeof fetch;
  }

  restore(): void {
    if (this.#original) globalThis.fetch = this.#original;
    this.cutPolls();
  }

  /** Breaks all open long polls, as a network drop does. */
  cutPolls(): void {
    for (const poll of this.#polls) poll.error(new Error('connection reset'));
    this.#polls.clear();
    this.openPolls = 0;
  }

  async #handle(url: string, init?: RequestInit): Promise<Response> {
    this.requests += 1;
    // Real requests take a moment; this also keeps a runaway loop from starving the test.
    await new Promise((resolve) => setTimeout(resolve, 2));
    const signal = init?.signal;
    if (signal?.aborted) throw signal.reason;
    if (this.down || this.failing.some((part) => url.includes(part))) throw new TypeError('fetch failed');
    if (this.hang) {
      return new Promise<Response>((_resolve, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
    // Like YouTube since December 2026: a secret only on request, and no session without it.
    if (url.includes('generate_screen_id')) {
      if (!url.includes('enable_screen_id_secret_generation=true')) return new Response('screen-1');
      return Response.json({ screenId: 'screen-1', screenIdSecret: 'secret-1' });
    }
    if (url.includes('/bc/bind') && !url.includes('screenIdSecret=secret-1')) return new Response('Invalid or missing screen id secret.', { status: 403 });
    if (url.includes('get_lounge_token_batch')) return Response.json({ screens: [{ loungeToken: 'lounge-1' }] });
    if (url.includes('RID=rpc')) return this.#longPoll(signal);
    if (url.includes('/bc/bind') && String(init?.body) === 'count=0') {
      const chunk = JSON.stringify([[0, ['c', 'sid-1', '', 8]], [1, ['S', 'gsession-1']]]);
      return new Response(`${chunk.length}\n${chunk}\n`);
    }
    return new Response('ok');
  }

  #longPoll(signal: AbortSignal | null | undefined): Response {
    let own: ReadableStreamDefaultController<Uint8Array>;
    const gone = (): void => {
      if (this.#polls.delete(own)) this.openPolls -= 1;
    };
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        own = controller;
        if (this.dropPolls) {
          controller.close();
          return;
        }
        this.#polls.add(controller);
        this.openPolls += 1;
        this.maxOpenPolls = Math.max(this.maxOpenPolls, this.openPolls);
        signal?.addEventListener('abort', () => {
          if (!this.#polls.has(controller)) return;
          gone();
          controller.error(signal.reason);
        });
      },
      cancel: gone,
    });
    return new Response(body);
  }
}
