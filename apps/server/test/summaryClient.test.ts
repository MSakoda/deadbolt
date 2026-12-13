import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { summarize, type GameSummary, type SummaryInput } from '@deadbolt/engine';
import { buildApp } from '../src/app';
import { ConsoleMailer } from '../src/mail';
import { Service } from '../src/service';
import { MemoryStore } from '../src/store';
import { checkSummary, SummaryClient, summaryConfigFromEnv, type SummaryConfig } from '../src/summaryClient';

const SECRET = 'test-secret-0123456789';
const URL_ = 'http://localhost:8788';

const input: SummaryInput = {
  status: 'won',
  round: 4,
  survivors: [
    { id: 's1', charId: 'dana', owner: 'u1', level: 1, xp: 9, alive: true },
    { id: 's2', charId: 'jonah', owner: 'u2', level: 0, xp: 3, alive: false },
  ],
  events: [
    { type: 'zombie_killed', zombieType: 'shambler', by: 's1' },
    { type: 'wounded', survivor: 's2' },
    { type: 'healed', medic: 's1', wounds: 1 },
    { type: 'door_opened', survivor: 's2' },
    { type: 'objective_taken', survivor: 's1', kind: 'keys' },
  ],
};
const tsAnswer = summarize(input);

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A client with a fake Java service; records calls and log lines. */
function client(mode: SummaryConfig['mode'], answer: (init: RequestInit) => Promise<Response>, timeoutMs = 3000) {
  const calls: { url: string; init: RequestInit }[] = [];
  const logs: string[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer(init);
  }) as unknown as typeof globalThis.fetch;
  const c = new SummaryClient({ mode, url: URL_, secret: SECRET, timeoutMs, fetch, log: (m) => logs.push(m) });
  return { c, calls, logs };
}

/** Java gives the same summary with one number changed, so a test can tell whose answer it got. */
const javaWithHealed = (healed: number): GameSummary => {
  const s = structuredClone(tsAnswer);
  s.survivors[0]!.healed = healed;
  return s;
};

/** A fetch that only ends when its signal aborts, like a server that never answers. Without a signal it never ends at all. */
const hang = (init: RequestInit) =>
  new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason)));

/** A fake Java answer that arrives only when the test calls `open`. */
function gate() {
  let open!: (r: Response) => void;
  const wait = new Promise<Response>((ok) => { open = ok; });
  return { wait, open };
}

describe('configuration', () => {
  // Requirement: with nothing set, the server uses TypeScript only and needs no Java service.
  it('defaults to TypeScript only when SUMMARY_MODE is unset', () => {
    expect(summaryConfigFromEnv({})).toEqual({ mode: 'off' });
  });

  // Requirement: a mistyped mode stops startup instead of silently doing something else.
  it('refuses an unknown mode', () => {
    expect(() => summaryConfigFromEnv({ SUMMARY_MODE: 'jav' })).toThrow(/SUMMARY_MODE/);
  });

  // Requirement: shadow and java modes cannot start without a URL and a secret of at least 16 characters.
  it('refuses shadow or java mode without a URL or with a missing or short secret', () => {
    expect(() => summaryConfigFromEnv({ SUMMARY_MODE: 'java', SUMMARY_SECRET: SECRET })).toThrow(/SUMMARY_URL/);
    expect(() => summaryConfigFromEnv({ SUMMARY_MODE: 'shadow', SUMMARY_URL: URL_ })).toThrow(/SUMMARY_SECRET/);
    expect(() => summaryConfigFromEnv({ SUMMARY_MODE: 'java', SUMMARY_URL: URL_, SUMMARY_SECRET: 'short' })).toThrow(/SUMMARY_SECRET/);
  });

  // Requirement: the secret is never sent unencrypted across the internet.
  it('accepts https anywhere but plain http only for this machine', () => {
    const env = (url: string) => ({ SUMMARY_MODE: 'java', SUMMARY_URL: url, SUMMARY_SECRET: SECRET });
    expect(() => summaryConfigFromEnv(env('http://summary.example.com'))).toThrow(/https/);
    expect(() => summaryConfigFromEnv(env('not a url'))).toThrow(/valid URL/);
    expect(summaryConfigFromEnv(env('https://summary.example.com')).url).toBe('https://summary.example.com');
    expect(summaryConfigFromEnv(env('http://localhost:8788')).timeoutMs).toBe(3000);
  });

  // Requirement: shadow mode waits long enough for a sleeping service to start, since no player waits on it.
  it('gives shadow mode a longer default timeout than java mode', () => {
    const env = (mode: string) => ({ SUMMARY_MODE: mode, SUMMARY_URL: URL_, SUMMARY_SECRET: SECRET });
    expect(summaryConfigFromEnv(env('shadow')).timeoutMs).toBe(30_000);
    expect(summaryConfigFromEnv(env('java')).timeoutMs).toBe(3000);
    expect(summaryConfigFromEnv({ ...env('shadow'), SUMMARY_TIMEOUT_MS: '5000' }).timeoutMs).toBe(5000);
  });

  // Requirement: the timeout is a sane whole number, so a typo cannot make every game end wait minutes.
  it('refuses a timeout that is not a whole number from 100 to 30000 ms', () => {
    for (const t of ['abc', '0', '99', '30001', '1.5']) {
      expect(() => summaryConfigFromEnv({ SUMMARY_MODE: 'java', SUMMARY_URL: URL_, SUMMARY_SECRET: SECRET, SUMMARY_TIMEOUT_MS: t })).toThrow(/TIMEOUT/);
    }
  });
});

describe('off mode', () => {
  // Requirement: in off mode the Java service is never contacted.
  it('answers from TypeScript without calling Java', async () => {
    const { c, calls } = client('off', async () => json(javaWithHealed(99)));
    expect(await c.summarize(input, 'g1')).toEqual({ summary: tsAnswer, source: 'ts' });
    expect(calls).toHaveLength(0);
  });
});

describe('java mode', () => {
  // Requirement: in java mode a healthy Java service's answer is the one saved.
  it("uses Java's answer when it is well formed", async () => {
    const { c } = client('java', async () => json(javaWithHealed(7)));
    const r = await c.summarize(input, 'g1');
    expect(r.source).toBe('java');
    expect(r.summary.survivors[0]!.healed).toBe(7);
  });

  // Requirement: the request matches the Java API: POST /v1/summaries, JSON, the secret in x-summary-secret.
  it('posts the summary input as JSON with the secret header', async () => {
    const { c, calls } = client('java', async () => json(tsAnswer));
    await c.summarize(input, 'g1');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://localhost:8788/v1/summaries');
    expect(calls[0]!.init.method).toBe('POST');
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h['content-type']).toBe('application/json');
    expect(h['x-summary-secret']).toBe(SECRET);
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(input);
  });

  // Requirement: if Java is down, the game still gets a summary from TypeScript.
  it('falls back to TypeScript when Java cannot be reached', async () => {
    const { c, logs } = client('java', async () => { throw new TypeError('fetch failed'); });
    expect(await c.summarize(input, 'g1')).toEqual({ summary: tsAnswer, source: 'ts-fallback' });
    expect(logs[0]).toMatch(/g1.*could not reach/);
  });

  // Requirement: a slow Java service holds up the end of a game for at most the timeout.
  it('gives up on a Java service that does not answer in time', async () => {
    const { c, logs } = client('java', hang, 150);
    const t0 = Date.now();
    expect(await c.summarize(input, 'g1')).toEqual({ summary: tsAnswer, source: 'ts-fallback' });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(logs[0]).toMatch(/no answer within 150 ms/);
  });

  // Requirement: an error status from Java (bad secret, crash, too large) never reaches players.
  it('falls back to TypeScript on an error status', async () => {
    for (const status of [400, 401, 413, 500, 503]) {
      const { c, logs } = client('java', async () => json({ title: 'nope' }, status));
      expect((await c.summarize(input, 'g1')).source).toBe('ts-fallback');
      expect(logs[0]).toContain(`status ${status}`);
    }
  });

  // Requirement: a response that is not JSON is treated as a failure, not a crash.
  it('falls back to TypeScript when the response is not JSON', async () => {
    const { c, logs } = client('java', async () => new Response('<html>Bad gateway</html>', { status: 200 }));
    expect((await c.summarize(input, 'g1')).source).toBe('ts-fallback');
    expect(logs[0]).toMatch(/not JSON/);
  });

  // Requirement: a wrong-shaped answer from Java is never saved as a game's summary.
  it('falls back to TypeScript when the JSON has the wrong shape', async () => {
    const broken: [string, (s: any) => unknown][] = [
      ['null', () => null],
      ['an array', () => [tsAnswer]],
      ['a missing field', (s) => { delete s.killTotal; return s; }],
      ['an extra field', (s) => ({ ...s, debug: true })],
      ['a bad outcome', (s) => ({ ...s, outcome: 'draw' })],
      ['a negative count', (s) => ({ ...s, doorsOpened: -1 })],
      ['a fraction', (s) => ({ ...s, rounds: 4.5 })],
      ['a count as text', (s) => ({ ...s, killTotal: '1' })],
      ['a missing zombie type', (s) => { delete s.kills.mutant; return s; }],
      ['survivors swapped', (s) => ({ ...s, survivors: [...s.survivors].reverse() })],
      ['a survivor missing', (s) => ({ ...s, survivors: s.survivors.slice(1) })],
      ['a survivor with alive as text', (s) => { s.survivors[0].alive = 'true'; return s; }],
      ['an objective that is a number', (s) => { s.survivors[0].objectives = [5]; return s; }],
    ];
    for (const [what, make] of broken) {
      const { c } = client('java', async () => json(make(structuredClone(tsAnswer))));
      expect((await c.summarize(input, 'g1')).source, what).toBe('ts-fallback');
    }
  });

  // Requirement: the shared secret never appears in the log.
  it('never logs the secret', async () => {
    for (const answer of [async () => { throw new TypeError('fetch failed'); }, async () => json({}, 401), async () => json({ bad: 1 })]) {
      const { c, logs } = client('java', answer);
      await c.summarize(input, 'g1');
      expect(logs.join('\n')).not.toContain(SECRET);
    }
  });
});

describe('shadow mode', () => {
  // Requirement: in shadow mode players always get the TypeScript summary at once, and Java's verdict comes later.
  it('answers with TypeScript at once and records a match when Java agrees', async () => {
    const { c, calls, logs } = client('shadow', async () => json(tsAnswer));
    const r = await c.summarize(input, 'g1');
    expect(r).toMatchObject({ summary: tsAnswer, source: 'ts', check: 'pending' });
    expect(await r.later).toBe('match');
    expect(calls).toHaveLength(1);
    expect(logs).toEqual([]);
  });

  // Requirement: a slow Java service never delays the answer in shadow mode.
  it('does not wait for Java before answering', async () => {
    const java = gate();
    const { c } = client('shadow', () => java.wait);
    const r = await c.summarize(input, 'g1');
    expect(r.check).toBe('pending');
    let done = false;
    void r.later!.then(() => { done = true; });
    await new Promise((ok) => setTimeout(ok, 20));
    expect(done).toBe(false);
    java.open(json(tsAnswer));
    expect(await r.later).toBe('match');
  });

  // Requirement: a disagreement is logged with where it differs, and players still get TypeScript's numbers.
  it('logs where Java disagrees and keeps the TypeScript answer', async () => {
    const { c, logs } = client('shadow', async () => json(javaWithHealed(99)));
    const r = await c.summarize(input, 'g7');
    expect(r.summary).toEqual(tsAnswer);
    expect(await r.later).toBe('mismatch');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('game g7 at survivors[0].healed');
  });

  // Requirement: a Java failure in shadow mode changes nothing for players and is recorded as failed, never thrown.
  it('records a failure when Java is down or slow', async () => {
    const down = client('shadow', async () => { throw new TypeError('fetch failed'); });
    const r1 = await down.c.summarize(input, 'g1');
    expect(r1.summary).toEqual(tsAnswer);
    expect(await r1.later).toBe('failed');
    const slow = client('shadow', hang, 100);
    expect(await (await slow.c.summarize(input, 'g1')).later).toBe('failed');
    expect(slow.logs[0]).toMatch(/no answer within 100 ms/);
  });

  // Requirement: every shared fixture's expected summary passes the response check and counts as a match.
  it('accepts every parity fixture as a match', async () => {
    const dir = new URL('../../../fixtures/summary/', import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThanOrEqual(10);
    for (const f of files) {
      const fx = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
      expect(checkSummary(fx.expected, fx.input), f).toBeNull();
      const { c } = client('shadow', async () => json(fx.expected));
      expect(await (await c.summarize(fx.input, f)).later, f).toBe('match');
    }
  });
});

// ---- the whole server: a game played to the end ------------------------------------------------

/** Two players play a bot game to the end on a server whose summaries come from `summaries`. */
async function playToEnd(summaries: SummaryClient) {
  const { chooseAction } = await import('@deadbolt/engine/src/bot');
  const mailer = new ConsoleMailer(true);
  const service = new Service({ store: new MemoryStore(), mailer, baseUrl: 'http://x.test', summaries });
  const app = buildApp({ service, jobSecret: 'secret' });
  const signIn = async (email: string) => {
    await app.inject({ method: 'POST', url: '/api/auth/request', payload: { email } });
    const mail = [...mailer.outbox].reverse().find((m) => m.to === email)!;
    const res = await app.inject({ method: 'GET', url: `/api/auth/verify?token=${/token=([\w-]+)/.exec(mail.text)![1]}` });
    return String(res.headers['set-cookie']).split(';')[0]!;
  };
  const call = async (cookie: string, method: 'GET' | 'POST', url: string, payload?: object) =>
    (await app.inject({ method, url, headers: { cookie }, payload })).json() as any;
  const a = await signIn('a@x.com');
  const id = (await call(a, 'POST', '/api/games', { name: 'G', players: [{ email: 'b@x.com' }] })).game.id as string;
  const b = await signIn('b@x.com');
  await call(b, 'POST', `/api/games/${id}/join`);
  await call(a, 'POST', `/api/games/${id}/start`);
  let game = await service.getGame(id);
  let last: any;
  for (let i = 0; i < 6000 && game.status === 'active'; i++) {
    last = await service.act(id, game.activeOwner!, [chooseAction(game.state!)]);
    game = await service.getGame(id);
  }
  const overMails = mailer.outbox.filter((m) => /You made it out|The block is lost/.test(m.subject));
  return { service, game, last, overMails, view: () => call(b, 'GET', `/api/games/${id}`), reload: () => service.getGame(id) };
}

describe('game end on the server', () => {
  // Requirement: finishing a game and emailing the summary work even when the Java service is down.
  it('ends the game, saves a TypeScript summary and emails everyone when Java is down', async () => {
    const { c } = client('java', async () => { throw new TypeError('fetch failed'); });
    const { game, last, overMails, view } = await playToEnd(c);
    expect(['won', 'lost']).toContain(game.status);
    expect(game.summarySource).toBe('ts-fallback');
    expect(game.summary!.outcome).toBe(game.status);
    expect(last.summary).toEqual(game.summary);
    expect((await view()).game.summary).toEqual(game.summary);
    expect(overMails.map((m) => m.to).sort()).toEqual(['a@x.com', 'b@x.com']);
  });

  // Requirement: the summary is worked out once at game end; looking at the game again never calls Java.
  it('asks Java once per game and serves the saved summary afterwards', async () => {
    const { c, calls } = client('java', async (init) => json(summarize(JSON.parse(String(init.body)))));
    const { game, view } = await playToEnd(c);
    expect(game.summarySource).toBe('java');
    await view();
    await view();
    expect(calls).toHaveLength(1);
  });

  // Requirement: in java mode, players and the email see Java's numbers, read from the saved copy.
  it("shows players Java's saved numbers in java mode", async () => {
    const { c } = client('java', async (init) => {
      const s = summarize(JSON.parse(String(init.body)));
      s.rounds = 999;
      return json(s);
    });
    const { game, view, overMails } = await playToEnd(c);
    expect(game.summary!.rounds).toBe(999);
    expect((await view()).game.summary.rounds).toBe(999);
    expect(overMails[0]!.text).toContain('round 999');
  });

  // Requirement: in shadow mode a disagreement is recorded on the game while players get TypeScript's numbers.
  it('records a shadow mismatch on the game and shows the TypeScript numbers', async () => {
    const { c, logs } = client('shadow', async (init) => {
      const s = summarize(JSON.parse(String(init.body)));
      s.doorsOpened += 1;
      return json(s);
    });
    const { service, game, reload } = await playToEnd(c);
    await service.settle();
    const after = await reload();
    expect(after.summaryCheck).toBe('mismatch');
    expect(after.summarySource).toBe('ts');
    expect(after.summary).toEqual(game.summary);
    expect(logs.join('\n')).toContain('doorsOpened');
  });

  // Requirement: in shadow mode the game ends and everyone is emailed without waiting for Java; the check is saved when Java answers.
  it('finishes the game before a slow Java answers, then saves the check', async () => {
    const java = gate();
    const { c } = client('shadow', () => java.wait);
    const { service, game, overMails, view, reload } = await playToEnd(c);
    expect(['won', 'lost']).toContain(game.status);
    expect(game.summaryCheck).toBe('pending');
    expect(overMails).toHaveLength(2);
    expect((await view()).game.summary).toEqual(game.summary);

    java.open(json(game.summary));
    await service.settle();
    const after = await reload();
    expect(after.summaryCheck).toBe('match');
    expect(after.status).toBe(game.status);
    expect(after.endMailed).toBe(true);
  });

  // Requirement: internal bookkeeping (where the summary came from) is not sent to players.
  it('keeps the summary source out of the game view', async () => {
    const { c } = client('shadow', async (init) => json(summarize(JSON.parse(String(init.body)))));
    const { view } = await playToEnd(c);
    const text = JSON.stringify(await view());
    expect(text).not.toContain('summarySource');
    expect(text).not.toContain('summaryCheck');
  });
});
