import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { applyAction, legalActions, type Action } from '@deadbolt/engine';
import { buildApp } from '../src/app';
import { ConsoleMailer, GmailMailer, rawMessage, ResendMailer } from '../src/mail';
import { LOGIN_TTL, Service } from '../src/service';
import { MemoryStore } from '../src/store';

let clock = Date.UTC(2023, 10, 14, 3, 0);
let mailer: ConsoleMailer;
let service: Service;
let app: FastifyInstance;

beforeEach(() => {
  clock = Date.UTC(2023, 10, 14, 3, 0);
  mailer = new ConsoleMailer(true);
  service = new Service({ store: new MemoryStore(), mailer, baseUrl: 'http://x.test', now: () => clock });
  app = buildApp({ service, jobSecret: 'secret' });
});

const tokenIn = (mail: { text: string }) => /token=([\w-]+)/.exec(mail.text)![1]!;
const lastMail = (to: string) => [...mailer.outbox].reverse().find((m) => m.to === to)!;

/** Full magic-link sign-in; returns the cookie header. */
async function signIn(email: string, next?: string): Promise<string> {
  await app.inject({ method: 'POST', url: '/api/auth/request', payload: { email, next } });
  const res = await app.inject({ method: 'GET', url: `/api/auth/verify?token=${tokenIn(lastMail(email))}` });
  expect(res.statusCode).toBe(302);
  return String(res.headers['set-cookie']).split(';')[0]!;
}

const call = async (cookie: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => {
  const res = await app.inject({ method, url, headers: { cookie }, payload: payload as object });
  return { status: res.statusCode, json: res.json() as any };
};

async function startedGame() {
  const a = await signIn('a@x.com');
  const created = await call(a, 'POST', '/api/games', { name: 'Group A', players: [{ email: 'b@x.com' }] });
  expect(created.status).toBe(201);
  const id = created.json.game.id as string;
  const b = await signIn('b@x.com');
  expect((await call(b, 'POST', `/api/games/${id}/join`)).status).toBe(200);
  expect((await call(a, 'POST', `/api/games/${id}/start`)).status).toBe(200);
  return { a, b, id };
}

/** Whichever of the two cookies owns the active survivor. */
async function whoIsUp(g: { a: string; b: string; id: string }) {
  const v = await call(g.a, 'GET', `/api/games/${g.id}`);
  return v.json.game.activeOwner === v.json.you.userId ? { up: g.a, other: g.b } : { up: g.b, other: g.a };
}

describe('magic-link login', () => {
  it('signs in once, creates the user and sets an HttpOnly cookie', async () => {
    await app.inject({ method: 'POST', url: '/api/auth/request', payload: { email: 'New@X.com' } });
    const mail = lastMail('new@x.com');
    const res = await app.inject({ method: 'GET', url: `/api/auth/verify?token=${tokenIn(mail)}` });
    expect(res.statusCode).toBe(302);
    expect(String(res.headers['set-cookie'])).toMatch(/HttpOnly/);
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;
    expect((await call(cookie, 'GET', '/api/me')).json.user.email).toBe('new@x.com');
  });

  it('rejects reuse of a link', async () => {
    await app.inject({ method: 'POST', url: '/api/auth/request', payload: { email: 'a@x.com' } });
    const t = tokenIn(lastMail('a@x.com'));
    expect((await app.inject({ method: 'GET', url: `/api/auth/verify?token=${t}` })).statusCode).toBe(302);
    // A used link sends the person to a fresh-link form, not a bare error.
    const again = await app.inject({ method: 'GET', url: `/api/auth/verify?token=${t}` });
    expect(again.statusCode).toBe(302);
    expect(again.headers.location).toBe('http://x.test/?expired=1&next=%2F');
  });

  it('rejects an expired link', async () => {
    await app.inject({ method: 'POST', url: '/api/auth/request', payload: { email: 'a@x.com' } });
    clock += LOGIN_TTL + 1;
    const res = await app.inject({ method: 'GET', url: `/api/auth/verify?token=${tokenIn(lastMail('a@x.com'))}` });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toContain('/?expired=1');
  });

  it('lets a link from a game email work more than once, and sends a signed-in person on to the game when it finally expires', async () => {
    const g = await startedGame();
    await service.runJobs();
    const up = await whoIsUp(g);
    const upEmail = up.up === g.a ? 'a@x.com' : 'b@x.com';
    const link = /(\/api\/auth\/verify\?token=[\w-]+)/.exec(lastMail(upEmail).text)![1]!;
    const first = await app.inject({ method: 'GET', url: link });
    const second = await app.inject({ method: 'GET', url: link }); // e.g. a mail scanner got there first
    expect(first.statusCode).toBe(302);
    expect(second.statusCode).toBe(302);
    expect(second.headers['set-cookie']).toBeDefined();
    expect(second.headers.location).toBe(`http://x.test/games/${g.id}`);
    clock += 29 * 24 * 3600_000;
    const fresh = await signIn(upEmail); // a session that outlives the emailed link
    clock += 2 * 24 * 3600_000;
    const late = await app.inject({ method: 'GET', url: link, headers: { cookie: fresh } });
    expect(late.headers.location).toBe(`http://x.test/games/${g.id}`);
    const stranger = await app.inject({ method: 'GET', url: link });
    expect(stranger.headers.location).toBe(`http://x.test/?expired=1&next=${encodeURIComponent('/games/' + g.id)}`);
  });

  it('stores only a hash of the token and refuses open redirects', async () => {
    await app.inject({ method: 'POST', url: '/api/auth/request', payload: { email: 'a@x.com', next: '//evil.test' } });
    const t = tokenIn(lastMail('a@x.com'));
    const stored = await service.store.list<{ hash: string }>('tokens');
    expect(JSON.stringify(stored)).not.toContain(t);
    const res = await app.inject({ method: 'GET', url: `/api/auth/verify?token=${t}` });
    expect(res.headers.location).toBe('http://x.test/');
  });

  it('rate-limits sign-in requests per address', async () => {
    for (let i = 0; i < 5; i++) await app.inject({ method: 'POST', url: '/api/auth/request', payload: { email: 'a@x.com' } });
    const res = await app.inject({ method: 'POST', url: '/api/auth/request', payload: { email: 'a@x.com' } });
    expect(res.statusCode).toBe(429);
  });

  it('requires a session for game routes', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/me' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/games/nope' })).statusCode).toBe(401);
  });

  it('logout kills the session', async () => {
    const a = await signIn('a@x.com');
    await call(a, 'POST', '/api/auth/logout');
    expect((await call(a, 'GET', '/api/me')).status).toBe(401);
  });
});

describe('games', () => {
  it('invites by email and starts once everyone joined', async () => {
    const a = await signIn('a@x.com');
    const created = await call(a, 'POST', '/api/games', { name: 'G', players: [{ email: 'b@x.com' }] });
    const id = created.json.game.id as string;
    expect(lastMail('b@x.com').subject).toMatch(/invited/);
    expect((await call(a, 'POST', `/api/games/${id}/start`)).status).toBe(409);
    // The invite link signs the invitee in and lands on the game.
    const res = await app.inject({ method: 'GET', url: `/api/auth/verify?token=${tokenIn(lastMail('b@x.com'))}` });
    expect(res.headers.location).toBe(`http://x.test/games/${id}`);
    const b = String(res.headers['set-cookie']).split(';')[0]!;
    await call(b, 'POST', `/api/games/${id}/join`);
    expect((await call(a, 'POST', `/api/games/${id}/start`)).status).toBe(200);
  });

  it('lets the host choose survivors for everyone and fills the rest automatically', async () => {
    const a = await signIn('a@x.com');
    const made = await call(a, 'POST', '/api/games', {
      name: 'G', survivorsPerPlayer: 1, hostCharIds: ['jonah'], players: [{ email: 'b@x.com', charIds: ['dana'] }, { email: 'c@x.com' }],
    });
    expect(made.status).toBe(201);
    const by = Object.fromEntries(made.json.game.members.map((m: any) => [m.role === 'host' ? 'a' : m.email ?? m.userId, m.charIds]));
    expect(by.a).toEqual(['jonah']);
    const all = made.json.game.members.flatMap((m: any) => m.charIds);
    expect(new Set(all).size).toBe(3);
    expect(all).toContain('dana');
    // The unchosen player never gets a survivor somebody already picked.
    const c = made.json.game.members.find((m: any) => m.email === 'c@x.com');
    expect(['jonah', 'dana']).not.toContain(c.charIds[0]);
  });

  it('lets one player control all six survivors, with no turn emails or nudges', async () => {
    const a = await signIn('a@x.com');
    const made = await call(a, 'POST', '/api/games', { name: 'Solo', survivorsPerPlayer: 6, players: [] });
    expect(made.status).toBe(201);
    const id = made.json.game.id as string;
    expect(made.json.game.members).toHaveLength(1);
    expect(new Set(made.json.game.members[0].charIds).size).toBe(6);
    expect((await call(a, 'POST', `/api/games/${id}/start`)).status).toBe(200);

    const v = (await call(a, 'GET', `/api/games/${id}`)).json;
    expect(v.game.activeOwner).toBe(v.you.userId);
    // The same player is up again after every survivor.
    expect((await call(a, 'POST', `/api/games/${id}/actions`, { actions: [{ type: 'end_turn' }] })).status).toBe(200);
    expect((await call(a, 'GET', `/api/games/${id}`)).json.game.activeOwner).toBe(v.you.userId);

    const sent = mailer.outbox.length;
    clock += 200 * 3600_000;
    await service.runJobs();
    expect(mailer.outbox.slice(sent).filter((m) => m.subject.includes('Solo'))).toEqual([]);
  });

  it('allows a single-survivor solo game and still caps players at six', async () => {
    const a = await signIn('a@x.com');
    expect((await call(a, 'POST', '/api/games', { name: 'One', players: [] })).status).toBe(201);
    const many = ['b', 'c', 'd', 'e', 'f', 'g'].map((n) => ({ email: `${n}@x.com` }));
    expect((await call(a, 'POST', '/api/games', { name: 'Seven', players: many })).status).toBe(400);
  });

  it('rejects unknown, duplicated and too many chosen survivors', async () => {
    const a = await signIn('a@x.com');
    const make = (extra: object) => call(a, 'POST', '/api/games', { name: 'G', players: [{ email: 'b@x.com' }], ...extra });
    expect((await make({ hostCharIds: ['nobody'] })).status).toBe(400);
    expect((await make({ hostCharIds: ['dana'], players: [{ email: 'b@x.com', charIds: ['dana'] }] })).status).toBe(400);
    expect((await make({ hostCharIds: ['dana', 'ray'] })).status).toBe(400);
    expect((await call(a, 'GET', '/api/me')).json.games).toEqual([]);
  });

  it('rejects a host who invites themself, in any letter case', async () => {
    const a = await signIn('a@x.com');
    const r = await call(a, 'POST', '/api/games', { name: 'G', players: [{ email: 'b@x.com' }, { email: ' A@X.com ' }] });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/your own email/);
    expect((await call(a, 'GET', '/api/me')).json.games).toEqual([]);
  });

  it('hides games from non-members and emails from non-hosts', async () => {
    const g = await startedGame();
    const c = await signIn('c@x.com');
    expect((await call(c, 'GET', `/api/games/${g.id}`)).status).toBe(404);
    const asHost = (await call(g.a, 'GET', `/api/games/${g.id}`)).json.game.members;
    const asPlayer = (await call(g.b, 'GET', `/api/games/${g.id}`)).json.game.members;
    expect(asHost.every((m: any) => m.email)).toBe(true);
    expect(asPlayer.some((m: any) => m.email)).toBe(false);
  });

  it('lets one email play in several games', async () => {
    const a = await signIn('a@x.com');
    await call(a, 'POST', '/api/games', { name: 'One', players: [{ email: 'b@x.com' }] });
    await call(a, 'POST', '/api/games', { name: 'Two', players: [{ email: 'c@x.com' }] });
    expect((await call(a, 'GET', '/api/me')).json.games).toHaveLength(2);
  });

  it('never sends deck order or the seed to clients', async () => {
    const g = await startedGame();
    const v = (await call(g.a, 'GET', `/api/games/${g.id}`)).json;
    expect(v.state.searchDeck.every((c: any) => c.item === 'wound')).toBe(true);
    expect(new Set(v.state.spawnDeck).size).toBe(1);
    expect(v.state.rng).toBe(0);
    expect(JSON.stringify(v)).not.toContain('"seed"');
    expect(Object.values(v.state.objectives as Record<string, any>).filter((o) => o.hidden).every((o) => o.kind === 'supplies')).toBe(true);
  });
});

describe('taking turns', () => {
  it('emails the active player when a turn starts', async () => {
    const g = await startedGame();
    const { up } = await whoIsUp(g);
    await service.runJobs();
    const email = (await call(up, 'GET', '/api/me')).json.user.email;
    expect(lastMail(email).subject).toMatch(/Your turn/);
  });

  it('rejects actions from the wrong seat', async () => {
    const g = await startedGame();
    const { other } = await whoIsUp(g);
    const res = await call(other, 'POST', `/api/games/${g.id}/actions`, { action: { type: 'end_turn' } });
    expect(res.status).toBe(403);
  });

  it('rejects illegal actions without changing the game', async () => {
    const g = await startedGame();
    const { up } = await whoIsUp(g);
    const before = (await call(up, 'GET', `/api/games/${g.id}`)).json.game.seq;
    const res = await call(up, 'POST', `/api/games/${g.id}/actions`, { action: { type: 'move', to: 'nowhere' } });
    expect(res.status).toBe(422);
    expect((await call(up, 'GET', `/api/games/${g.id}`)).json.game.seq).toBe(before);
  });

  it('applies legal actions, passes the turn and emails the next player', async () => {
    const g = await startedGame();
    const { up, other } = await whoIsUp(g);
    await service.runJobs();
    const legal = (await call(up, 'GET', `/api/games/${g.id}/legal`)).json.actions as Action[];
    expect(legal.length).toBeGreaterThan(0);
    const res = await call(up, 'POST', `/api/games/${g.id}/actions`, { action: { type: 'end_turn' } });
    expect(res.status).toBe(200);
    const v = (await call(other, 'GET', `/api/games/${g.id}`)).json;
    expect(v.game.activeOwner).toBe(v.you.userId);
    mailer.outbox.length = 0;
    await service.runJobs();
    const email = (await call(other, 'GET', '/api/me')).json.user.email;
    expect(lastMail(email).subject).toMatch(/Your turn/);
  });

  it('rebuilds the same state by replaying the log from the seed', async () => {
    const g = await startedGame();
    for (let i = 0; i < 4; i++) {
      const { up } = await whoIsUp(g);
      const { actions } = (await call(up, 'GET', `/api/games/${g.id}/legal`)).json as { actions: Action[] };
      const pick = actions.find((a) => a.type !== 'end_turn') ?? { type: 'end_turn' };
      await call(up, 'POST', `/api/games/${g.id}/actions`, { action: pick });
    }
    const game = await service.getGame(g.id);
    const log = await service.log(g.id);
    const { createGame } = await import('@deadbolt/engine');
    let st = createGame({
      seed: game.seed,
      survivors: game.members.flatMap((m) => m.charIds.map((charId) => ({ charId, owner: m.userId }))),
    }).state;
    for (const e of log.filter((l) => l.kind === 'action')) {
      const r = applyAction(st, e.action as Action);
      if (!r.ok) throw new Error(r.error);
      st = r.state;
    }
    expect(st).toEqual(game.state);
    expect(legalActions(st, game.activeOwner!).length).toBeGreaterThan(0);
  });

  it('records the recap since you last looked', async () => {
    const g = await startedGame();
    const { up, other } = await whoIsUp(g);
    await call(up, 'POST', `/api/games/${g.id}/actions`, { action: { type: 'end_turn' } });
    const v = (await call(other, 'GET', `/api/games/${g.id}`)).json;
    expect(v.recap.length).toBeGreaterThan(0);
    await call(other, 'POST', `/api/games/${g.id}/seen`, { seq: v.game.seq });
    expect((await call(other, 'GET', `/api/games/${g.id}`)).json.recap).toHaveLength(0);
  });
});

describe('nudges and host controls', () => {
  it('sends nudges on schedule, then prompts the host, and not for stale turns', async () => {
    const g = await startedGame();
    const { up } = await whoIsUp(g);
    const upEmail = (await call(up, 'GET', '/api/me')).json.user.email;
    await service.runJobs();
    mailer.outbox.length = 0;
    clock += 25 * 3600_000;
    await service.runJobs();
    expect(mailer.outbox.map((m) => m.subject).join()).toMatch(/Reminder/);
    expect(mailer.outbox.every((m) => m.to === upEmail)).toBe(true);
    mailer.outbox.length = 0;
    clock += 7 * 24 * 3600_000;
    await service.runJobs();
    expect(mailer.outbox.some((m) => /skip or hand over/.test(m.subject) && m.to === 'a@x.com')).toBe(true);
  });

  it('skips queued reminders once the player has moved', async () => {
    const g = await startedGame();
    const { up } = await whoIsUp(g);
    const upEmail = (await call(up, 'GET', '/api/me')).json.user.email;
    await service.runJobs();
    await call(up, 'POST', `/api/games/${g.id}/actions`, { action: { type: 'end_turn' } });
    await service.runJobs();
    mailer.outbox.length = 0;
    clock += 30 * 3600_000;
    const r = await service.runJobs();
    expect(r.skipped).toBeGreaterThan(0);
    // The next player is now up and is nudged; the one who already moved is not.
    expect(mailer.outbox.filter((m) => /Reminder/.test(m.subject) && m.to === upEmail)).toHaveLength(0);
  });

  it('protects host actions and lets the host skip, hand over and transfer', async () => {
    const g = await startedGame();
    expect((await call(g.b, 'POST', `/api/games/${g.id}/host/skip`)).status).toBe(403);
    expect((await call(g.b, 'POST', `/api/games/${g.id}/host/nudge`)).status).toBe(403);

    const before = (await call(g.a, 'GET', `/api/games/${g.id}`)).json;
    expect((await call(g.a, 'POST', `/api/games/${g.id}/host/skip`)).status).toBe(200);
    const after = (await call(g.a, 'GET', `/api/games/${g.id}`)).json;
    expect(after.game.activeOwner).not.toBe(before.game.activeOwner);

    const members = after.game.members as { userId: string; charIds: string[]; role: string }[];
    const bMember = members.find((m) => m.role === 'player')!;
    const hostMember = members.find((m) => m.role === 'host')!;
    const hand = await call(g.a, 'POST', `/api/games/${g.id}/host/handover`, { charId: hostMember.charIds[0], to: bMember.userId });
    expect(hand.status).toBe(200);
    const moved = (await call(g.a, 'GET', `/api/games/${g.id}`)).json;
    expect(moved.state.survivors[hostMember.charIds[0]!].owner).toBe(bMember.userId);

    expect((await call(g.a, 'POST', `/api/games/${g.id}/host/transfer`, { to: bMember.userId })).status).toBe(200);
    expect((await call(g.a, 'POST', `/api/games/${g.id}/host/skip`)).status).toBe(403);
    expect((await call(g.b, 'PUT', `/api/games/${g.id}/host/nudges`, { hours: [12, 48] })).json.nudgeHours).toEqual([12, 48]);
    const log = await service.log(g.id);
    expect(log.filter((e) => e.kind === 'host').map((e) => (e.action as any).type)).toEqual([
      'start', 'skip', 'handover', 'transfer_host',
    ]);
  });

  it('lets only the host cancel a game, stops turns and mail, and tells the others', async () => {
    const g = await startedGame();
    expect((await call(g.b, 'POST', `/api/games/${g.id}/host/cancel`)).status).toBe(403);
    const { up } = await whoIsUp(g);
    expect((await call(g.a, 'POST', `/api/games/${g.id}/host/cancel`)).status).toBe(200);
    expect(lastMail('b@x.com').subject).toMatch(/cancelled/);
    const v = (await call(g.a, 'GET', `/api/games/${g.id}`)).json;
    expect(v.game.status).toBe('abandoned');
    expect(v.game.activeOwner).toBeNull();
    expect((await call(up, 'POST', `/api/games/${g.id}/actions`, { actions: [{ type: 'end_turn' }] })).status).toBe(409);
    expect((await call(g.a, 'POST', `/api/games/${g.id}/host/cancel`)).status).toBe(409);
    // Queued reminders for the cancelled game are dropped.
    const sent = mailer.outbox.length;
    clock += 200 * 3600_000;
    await service.runJobs();
    expect(mailer.outbox.slice(sent).filter((m) => /\[Group A\]/.test(m.subject))).toEqual([]);
  });

  it('cancels a game that has not started and blocks late joins', async () => {
    const a = await signIn('a@x.com');
    const id = (await call(a, 'POST', '/api/games', { name: 'G', players: [{ email: 'b@x.com' }] })).json.game.id as string;
    const b = await signIn('b@x.com');
    expect((await call(a, 'POST', `/api/games/${id}/host/cancel`)).status).toBe(200);
    expect((await call(b, 'POST', `/api/games/${id}/join`)).status).toBe(409);
    expect((await call(a, 'POST', `/api/games/${id}/start`)).status).toBe(409);
  });

  it('guards the cron endpoint with the shared secret', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/jobs/run' })).statusCode).toBe(403);
    const ok = await app.inject({ method: 'POST', url: '/api/jobs/run', headers: { 'x-job-secret': 'secret' } });
    expect(ok.statusCode).toBe(200);
  });
});

describe('daily digest', () => {
  const digests = () => mailer.outbox.filter((m) => /what happened/.test(m.subject));

  it('sends at 8 AM in the player timezone, once a day, only when something happened', async () => {
    const g = await startedGame();
    const { up, other } = await whoIsUp(g);
    const otherEmail = (await call(other, 'GET', '/api/me')).json.user.email;
    await service.setTimezone((await call(other, 'GET', '/api/me')).json.user.id, 'Asia/Tokyo');
    // 2023-11-14 06:00 UTC is 15:00 in Tokyo (past 8) and 06:00 in UTC (before 8).
    clock = Date.UTC(2023, 10, 14, 6, 0);
    await service.runJobs();
    expect(digests()).toHaveLength(0); // nothing has happened yet that the others did
    await call(up, 'POST', `/api/games/${g.id}/actions`, { action: { type: 'end_turn' } });
    await service.runJobs();
    expect(digests().map((m) => m.to)).toEqual([otherEmail]);
    expect(digests()[0]!.text).toMatch(/YOUR TURN/);
    await service.runJobs();
    expect(digests()).toHaveLength(1); // once per local day
    clock = Date.UTC(2023, 10, 14, 23, 0); // the UTC player's 23:00: past 8 AM
    await call(other, 'POST', `/api/games/${g.id}/actions`, { action: { type: 'end_turn' } });
    await service.runJobs();
    expect(digests().some((m) => m.to !== otherEmail)).toBe(true);
  });

  it('rejects unknown timezones', async () => {
    const a = await signIn('a@x.com');
    const res = await app.inject({ method: 'PATCH', url: '/api/me', headers: { cookie: a }, payload: { tz: 'Mars/Base' } });
    expect(res.statusCode).toBe(400);
  });
});

describe('batched actions', () => {
  it('applies a batch atomically: one bad action leaves the game untouched', async () => {
    const g = await startedGame();
    const { up } = await whoIsUp(g);
    const before = (await call(up, 'GET', `/api/games/${g.id}`)).json;
    const bad = await call(up, 'POST', `/api/games/${g.id}/actions`, {
      actions: [{ type: 'noise' }, { type: 'move', to: 'nowhere' }],
    });
    expect(bad.status).toBe(422);
    expect(bad.json.error).toMatch(/action 2/);
    const after = (await call(up, 'GET', `/api/games/${g.id}`)).json;
    expect(after.game.seq).toBe(before.game.seq);
    expect(after.state).toEqual(before.state);
  });

  it('applies a legal batch and logs each action', async () => {
    const g = await startedGame();
    const { up, other } = await whoIsUp(g);
    const res = await call(up, 'POST', `/api/games/${g.id}/actions`, { actions: [{ type: 'noise' }, { type: 'end_turn' }] });
    expect(res.status).toBe(200);
    expect((await service.log(g.id)).filter((e) => e.kind === 'action')).toHaveLength(2);
    // Nothing may follow end_turn in the same batch: the seat has changed.
    const late = await call(other, 'POST', `/api/games/${g.id}/actions`, { actions: [{ type: 'end_turn' }, { type: 'noise' }] });
    expect(late.status).toBe(403);
  });
});

describe('replay', () => {
  it('creates a public replay link when the game ends, without leaking emails or the seed', async () => {
    const { chooseAction } = await import('@deadbolt/engine/src/bot');
    const g = await startedGame();
    let game = await service.getGame(g.id);
    expect(game.replayToken).toBeUndefined();
    expect((await app.inject({ method: 'GET', url: '/api/replay/nope' })).statusCode).toBe(404);
    for (let i = 0; i < 6000 && game.status === 'active'; i++) {
      await service.act(g.id, game.activeOwner!, [chooseAction(game.state!)]);
      game = await service.getGame(g.id);
    }
    expect(['won', 'lost']).toContain(game.status);
    expect(game.replayToken).toBeTruthy();

    // Members see the token; the replay itself needs no login.
    const v = (await call(g.a, 'GET', `/api/games/${g.id}`)).json;
    expect(v.game.replay).toBe(game.replayToken);
    const res = await app.inject({ method: 'GET', url: `/api/replay/${game.replayToken}` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.outcome).toBe(game.status);
    expect(body.steps.length).toBeGreaterThan(5);
    expect(body.steps.every((st: any) => st.events.every((e: any) => e.type !== 'attack' && e.type !== 'cards_drawn'))).toBe(true);
    const text = JSON.stringify(body);
    expect(text).not.toContain('@x.com');
    expect(text).not.toContain('"seed"');
    expect(body.initial.searchDeck.every((c: any) => c.item === 'wound')).toBe(true);
  });
});

describe('game over', () => {
  it('gives every player a summary and one email, once', async () => {
    const { chooseAction } = await import('@deadbolt/engine/src/bot');
    const g = await startedGame();
    let game = await service.getGame(g.id);
    expect((await call(g.a, 'GET', `/api/games/${g.id}`)).json.game.summary).toBeNull();
    const before = mailer.outbox.length;
    let last: any;
    for (let i = 0; i < 6000 && game.status === 'active'; i++) {
      last = await service.act(g.id, game.activeOwner!, [chooseAction(game.state!)]);
      game = await service.getGame(g.id);
    }
    expect(game.status).not.toBe('active');
    // The call that ended the game already carries the numbers.
    expect(last.summary.outcome).toBe(game.status);

    const v = (await call(g.b, 'GET', `/api/games/${g.id}`)).json;
    const sum = v.game.summary;
    expect(sum.outcome).toBe(game.status);
    expect(sum.survivors.length).toBe(game.state!.turnOrder.length);
    // Credit per survivor never exceeds the team total.
    expect(sum.survivors.reduce((n: number, x: any) => n + x.killTotal, 0)).toBeLessThanOrEqual(sum.killTotal);
    expect(sum.killTotal).toBeGreaterThan(0);

    const over = mailer.outbox.slice(before).filter((m) => /You made it out|The block is lost/.test(m.subject));
    expect(over.map((m) => m.to).sort()).toEqual(['a@x.com', 'b@x.com']);
    expect(over[0]!.text).toMatch(/level \d/);
    expect(over[0]!.text).toMatch(/zombies? killed/);
    expect(over[0]!.text).toContain('/api/auth/verify');

    // Looking again, or more changes, never sends it a second time.
    await call(g.a, 'GET', `/api/games/${g.id}`);
    await service.runJobs();
    expect(mailer.outbox.slice(before).filter((m) => /You made it out|The block is lost/.test(m.subject))).toHaveLength(2);

    // Daily digests may report the final moves once, then never mention the finished game again.
    const digestsAbout = () => mailer.outbox.filter((m) => /what happened/.test(m.subject) && m.text.includes('Group A'));
    clock = Date.UTC(2023, 10, 15, 9, 0); // past 8 AM UTC, the players' default timezone
    await service.runJobs();
    const settled = digestsAbout().length;
    for (let day = 0; day < 3; day++) {
      clock += 24 * 3600_000;
      await service.runJobs();
    }
    expect(digestsAbout()).toHaveLength(settled);
  });
});

describe('email notifications off', () => {
  const build = (store: MemoryStore, emailNotifications: boolean) => {
    service = new Service({ store, mailer, baseUrl: 'http://x.test', now: () => clock, emailNotifications });
    app = buildApp({ service, jobSecret: 'secret' });
  };

  it('sends nothing but sign-in links through a whole game', async () => {
    const { chooseAction } = await import('@deadbolt/engine/src/bot');
    build(new MemoryStore(), false);
    const g = await startedGame();
    expect((await call(g.a, 'GET', '/api/me')).json.emailNotifications).toBe(false);
    expect((await call(g.a, 'GET', `/api/games/${g.id}`)).json.emailNotifications).toBe(false);
    expect((await call(g.a, 'POST', `/api/games/${g.id}/host/nudge`)).status).toBe(409);
    expect((await call(g.a, 'POST', `/api/games/${g.id}/host/skip`)).status).toBe(200);
    let game = await service.getGame(g.id);
    for (let i = 0; i < 6000 && game.status === 'active'; i++) {
      await service.act(g.id, game.activeOwner!, [chooseAction(game.state!)]);
      game = await service.getGame(g.id);
    }
    expect(game.status).not.toBe('active');
    const second = (await call(g.a, 'POST', '/api/games', { name: 'G2', players: [{ email: 'b@x.com' }] })).json.game.id;
    expect((await call(g.a, 'POST', `/api/games/${second}/host/cancel`)).status).toBe(200);
    clock = Date.UTC(2023, 10, 24, 9, 0);
    await service.runJobs();
    expect(mailer.outbox.map((m) => m.subject)).toEqual(['Your Deadbolt sign-in link', 'Your Deadbolt sign-in link']);
  });

  it('drops emails queued before the switch instead of sending them later', async () => {
    const store = new MemoryStore();
    build(store, true);
    await startedGame();
    const before = mailer.outbox.length;
    build(store, false);
    clock += 200 * 3600_000;
    expect((await service.runJobs()).sent).toBe(0);
    build(store, true);
    await service.runJobs();
    expect(mailer.outbox.slice(before).filter((m) => /Your turn|Reminder|has not moved/.test(m.subject))).toEqual([]);
  });
});

describe('serving the web app', () => {
  it('serves the built site with an SPA fallback for client routes and keeps /api as JSON', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deadbolt-web-'));
    writeFileSync(join(dir, 'index.html'), '<html>deadbolt app</html>');
    const web = buildApp({ service, jobSecret: 'secret', staticDir: dir });
    const page = (url: string, accept = 'text/html') => web.inject({ method: 'GET', url, headers: { accept } });
    expect((await page('/')).body).toContain('deadbolt app');
    expect((await page('/games/abc123')).body).toContain('deadbolt app');
    expect((await page('/replay/tok_en-1')).body).toContain('deadbolt app');
    expect((await page('/api/me', 'application/json')).statusCode).toBe(401);
    const missing = await page('/api/nope', 'text/html');
    expect(missing.statusCode).toBe(404);
    expect(missing.body).not.toContain('deadbolt app');
    expect((await page('/health')).json()).toEqual({ ok: true });
  });
});

describe('Resend mailer', () => {
  const mail = { to: 'b@x.com', subject: 'Hi', text: 'secret link' };

  it('posts the message to Resend with the key and sender', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const ok = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response('{"id":"1"}', { status: 200 }); }) as unknown as typeof fetch;
    await new ResendMailer('re_key', 'Deadbolt <hi@d.test>', ok).send(mail);
    expect(calls[0]!.url).toBe('https://api.resend.com/emails');
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer re_key');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ from: 'Deadbolt <hi@d.test>', to: ['b@x.com'], subject: 'Hi', text: 'secret link' });
  });

  it('fails with a 502 and never logs the mail body', async () => {
    const logged: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
    try {
      const bad = (async () => new Response('{"message":"You can only send testing emails to your own email address"}', { status: 403 })) as unknown as typeof fetch;
      await expect(new ResendMailer('k', 'f', bad).send(mail)).rejects.toMatchObject({ status: 502 });
      expect(logged.join('\n')).toContain('403');
      expect(logged.join('\n')).not.toContain('secret link');
    } finally { console.error = orig; }
  });

  it('keeps a reminder queued when sending fails, and sends it on a later run', async () => {
    await startedGame();
    const real = (service as unknown as { mailer: unknown }).mailer;
    (service as unknown as { mailer: unknown }).mailer = { send: async () => { throw new Error('boom'); } };
    const quiet = console.error;
    console.error = () => undefined;
    try { expect(await service.runJobs()).toEqual({ sent: 0, skipped: 0 }); } finally { console.error = quiet; }
    (service as unknown as { mailer: unknown }).mailer = real;
    expect((await service.runJobs()).sent).toBeGreaterThan(0);
  });
});

describe('Gmail mailer', () => {
  const cfg = { user: 'me@gmail.com', clientId: 'cid', clientSecret: 'csecret', refreshToken: 'rtoken', name: 'Deadbolt' };
  const mail = { to: 'b@x.com', subject: 'Your turn: \u00e9t\u00e9', text: 'open this link\nline two' };
  const decode = (raw: string) => Buffer.from(raw, 'base64url').toString('utf8');

  it('refreshes a token once, reuses it, and sends a UTF-8 message through the Gmail API', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    let t = 1_000_000;
    const f = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return url.includes('oauth2')
        ? new Response('{"access_token":"at1","expires_in":3600}', { status: 200 })
        : new Response('{"id":"m1"}', { status: 200 });
    }) as unknown as typeof fetch;
    const m = new GmailMailer(cfg, f, () => t);
    await m.send(mail);
    await m.send(mail);
    expect(calls.map((c) => c.url.includes('oauth2'))).toEqual([true, false, false]);
    expect(String(calls[0]!.init.body)).toContain('refresh_token=rtoken');
    expect((calls[1]!.init.headers as Record<string, string>).authorization).toBe('Bearer at1');
    const msg = decode(JSON.parse(String(calls[1]!.init.body)).raw);
    expect(msg).toContain('To: b@x.com');
    expect(msg).toContain('From: =?UTF-8?B?' + Buffer.from('Deadbolt').toString('base64') + '?= <me@gmail.com>');
    expect(msg).toContain('Subject: =?UTF-8?B?' + Buffer.from(mail.subject).toString('base64') + '?=');
    const body = msg.split('\r\n\r\n')[1]!.replace(/\r\n/g, '');
    expect(Buffer.from(body, 'base64').toString('utf8')).toBe(mail.text);
    // Past expiry it asks for a new token.
    t += 3600_000;
    await m.send(mail);
    expect(calls.filter((c) => c.url.includes('oauth2'))).toHaveLength(2);
  });

  it('cannot be tricked into extra headers through the address or subject', () => {
    const msg = decode(rawMessage({ address: 'me@gmail.com' }, { to: 'b@x.com\r\nBcc: evil@x.com', subject: 'hi\r\nBcc: evil@x.com', text: 't' }));
    const head = msg.split('\r\n\r\n')[0]!;
    expect(head.split('\r\n').filter((l) => l.startsWith('Bcc:'))).toEqual([]);
  });

  it('fails with a 502 and never logs tokens or the mail body', async () => {
    const logged: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
    try {
      const badToken = (async () => new Response('{"error":"invalid_grant"}', { status: 400 })) as unknown as typeof fetch;
      await expect(new GmailMailer(cfg, badToken).send(mail)).rejects.toMatchObject({ status: 502 });
      const badSend = (async (url: string) => url.includes('oauth2')
        ? new Response('{"access_token":"at1","expires_in":3600}', { status: 200 })
        : new Response('{"error":{"message":"Daily user sending limit exceeded"}}', { status: 429 })) as unknown as typeof fetch;
      await expect(new GmailMailer(cfg, badSend).send(mail)).rejects.toMatchObject({ status: 502 });
      const all = logged.join('\n');
      expect(all).toContain('invalid_grant');
      expect(all).toContain('429');
      for (const secret of ['rtoken', 'csecret', 'at1', 'open this link']) expect(all).not.toContain(secret);
    } finally { console.error = orig; }
  });
});

describe('email look', () => {
  it('sends the invitation as styled HTML with the text version, and escapes the game name', async () => {
    const a = await signIn('a@x.com');
    await call(a, 'POST', '/api/games', { name: 'Bob\'s <b>game</b>', players: [{ email: 'b@x.com' }] });
    const m = lastMail('b@x.com');
    expect(m.subject).toMatch(/invited you to play/);
    expect(m.html).toContain('Open the game and join');
    expect(m.html).not.toContain('<b>game</b>');
    expect(m.html).toContain('&lt;b&gt;game&lt;/b&gt;');
    expect(m.text).toMatch(/token=[\w-]+/);
  });

  it('gives every kind of email an HTML version', async () => {
    const g = await startedGame();
    await call(g.a, 'POST', `/api/games/${g.id}/host/skip`);
    await call(g.a, 'POST', `/api/games/${g.id}/host/cancel`);
    await service.runJobs();
    const withoutHtml = mailer.outbox.filter((m) => !m.html);
    expect(withoutHtml).toEqual([]);
    expect(mailer.outbox.length).toBeGreaterThan(3);
  });
});

describe('game chat', () => {
  it('lets members talk, tracks unread per player and never sends email', async () => {
    const g = await startedGame();
    const mailsBefore = mailer.outbox.length;
    expect((await call(g.a, 'POST', `/api/games/${g.id}/chat`, { text: '  Go east first  ' })).json.message.text).toBe('Go east first');
    clock += 5000;
    await call(g.b, 'POST', `/api/games/${g.id}/chat`, { text: 'Agreed <b>x</b>' });
    const forA = (await call(g.a, 'GET', `/api/games/${g.id}/chat`)).json;
    expect(forA.messages.map((m: any) => m.text)).toEqual(['Go east first', 'Agreed <b>x</b>']);
    expect(forA.unread).toBe(1); // only the other player's message counts
    const forB = (await call(g.b, 'GET', `/api/games/${g.id}/chat`)).json;
    expect(forB.unread).toBe(1);
    expect((await call(g.a, 'GET', `/api/me`)).json.games[0].chatUnread).toBe(1);
    await call(g.a, 'POST', `/api/games/${g.id}/chat/seen`, { at: forA.messages[1].at });
    expect((await call(g.a, 'GET', `/api/games/${g.id}/chat`)).json.unread).toBe(0);
    expect((await call(g.a, 'GET', `/api/games/${g.id}/chat?since=${forA.messages[0].at}`)).json.messages).toHaveLength(1);
    expect(mailer.outbox.length).toBe(mailsBefore);
  });

  it('keeps order for messages sent in the same millisecond', async () => {
    const g = await startedGame();
    for (const t of ['one', 'two', 'three']) await call(g.a, 'POST', `/api/games/${g.id}/chat`, { text: t });
    expect((await call(g.b, 'GET', `/api/games/${g.id}/chat`)).json.messages.map((m: any) => m.text)).toEqual(['one', 'two', 'three']);
  });

  it('rejects outsiders, empty, over-long and too-fast messages', async () => {
    const g = await startedGame();
    const c = await signIn('c@x.com');
    expect((await call(c, 'GET', `/api/games/${g.id}/chat`)).status).toBe(404);
    expect((await call(c, 'POST', `/api/games/${g.id}/chat`, { text: 'hi' })).status).toBe(404);
    expect((await call(g.a, 'POST', `/api/games/${g.id}/chat`, { text: '   ' })).status).toBe(400);
    expect((await call(g.a, 'POST', `/api/games/${g.id}/chat`, { text: 'x'.repeat(1001) })).status).toBe(400);
    for (let i = 0; i < 15; i++) expect((await call(g.a, 'POST', `/api/games/${g.id}/chat`, { text: `m${i}` })).status).toBe(200);
    expect((await call(g.a, 'POST', `/api/games/${g.id}/chat`, { text: 'one more' })).status).toBe(429);
    clock += 61_000;
    expect((await call(g.a, 'POST', `/api/games/${g.id}/chat`, { text: 'later' })).status).toBe(200);
  });
});

describe('owner-managed access', () => {
  const useOwner = (cap?: number) => {
    mailer = new ConsoleMailer(true);
    service = new Service({ store: new MemoryStore(), mailer, baseUrl: 'http://x.test', now: () => clock, adminEmails: ['Owner@x.com'], dailyMailCap: cap });
    app = buildApp({ service, jobSecret: 'secret' });
  };
  beforeEach(() => useOwner());

  it('sends no sign-in email to strangers, and the answer looks the same', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/auth/request', payload: { email: 'stranger@x.com' } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    expect(mailer.outbox).toHaveLength(0);
    const o = await signIn('owner@x.com'); // owners can always sign in, in any letter case
    expect((await call(o, 'GET', '/api/me')).json).toMatchObject({ canHost: true, isAdmin: true });
  });

  it('lets the owner approve hosts; their invitees can sign in and play but not host or manage hosts', async () => {
    const o = await signIn('owner@x.com');
    expect((await call(o, 'POST', '/api/admin/hosts', { email: 'Host@x.com' })).status).toBe(200);
    expect((await call(o, 'GET', '/api/admin/hosts')).json.hosts.map((h: any) => h.email)).toEqual(['host@x.com']);
    const h = await signIn('host@x.com');
    expect((await call(h, 'GET', '/api/me')).json).toMatchObject({ canHost: true, isAdmin: false });
    const created = await call(h, 'POST', '/api/games', { name: 'G', players: [{ email: 'friend@x.com' }] });
    expect(created.status).toBe(201);
    const f = await signIn('friend@x.com'); // invited, so known
    expect((await call(f, 'GET', '/api/me')).json.canHost).toBe(false);
    expect((await call(f, 'POST', '/api/games', { name: 'Chain', players: [{ email: 'victim@x.com' }] })).status).toBe(403);
    expect((await call(f, 'POST', '/api/admin/hosts', { email: 'victim@x.com' })).status).toBe(403);
    expect((await call(h, 'GET', '/api/admin/hosts')).status).toBe(403);
    expect(mailer.outbox.some((m) => m.to === 'victim@x.com')).toBe(false);
  });

  it('stops a removed host from starting games', async () => {
    const o = await signIn('owner@x.com');
    await call(o, 'POST', '/api/admin/hosts', { email: 'host@x.com' });
    const h = await signIn('host@x.com');
    await call(o, 'POST', '/api/admin/hosts/remove', { email: 'host@x.com' });
    expect((await call(o, 'GET', '/api/admin/hosts')).json.hosts).toEqual([]);
    expect((await call(h, 'POST', '/api/games', { name: 'G', players: [] })).status).toBe(403);
  });

  it('caps emails per day and starts over the next day', async () => {
    useOwner(2);
    for (let i = 0; i < 2; i++) expect((await app.inject({ method: 'POST', url: '/api/auth/request', payload: { email: 'owner@x.com' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/auth/request', payload: { email: 'owner@x.com' } })).statusCode).toBe(429);
    expect(mailer.outbox).toHaveLength(2);
    clock += 25 * 3600_000;
    expect((await app.inject({ method: 'POST', url: '/api/auth/request', payload: { email: 'owner@x.com' } })).statusCode).toBe(200);
  });

  it('stays open when no owner is configured', async () => {
    mailer = new ConsoleMailer(true);
    service = new Service({ store: new MemoryStore(), mailer, baseUrl: 'http://x.test', now: () => clock });
    app = buildApp({ service, jobSecret: 'secret' });
    const a = await signIn('anyone@x.com');
    expect((await call(a, 'POST', '/api/games', { name: 'G', players: [] })).status).toBe(201);
  });
});
