import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import {
  applyAction,
  CHARACTERS,
  SPAWN_CARDS,
  createGame,
  legalActions,
  RULES_VERSION,
  summarizeGame,
  summaryInput,
  type Action,
  type GameSummary,
  type GameEvent,
  type GameState,
} from '@deadbolt/engine';
import { renderEmail, type EmailContent } from './email';
import type { Mailer } from './mail';
import type { Store } from './store';
import { SummaryClient, type ShadowCheck } from './summaryClient';
import {
  HttpError,
  type ChatMessage,
  type EmailJob,
  type Game,
  type LogEntry,
  type LoginToken,
  type Member,
  type Session,
  type User,
} from './types';

const CHAT_MAX = 1000;

interface HostDoc { email: string; addedAt: number; addedBy: string; active: boolean }
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const LOGIN_TTL = 30 * MINUTE;
/** Links in invite and turn emails sit in an inbox for days. */
export const MAIL_LINK_TTL = 30 * DAY;
export const SESSION_TTL = 30 * DAY;
const DEFAULT_NUDGE_HOURS = [24, 72, 168];
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export interface Deps {
  store: Store;
  mailer: Mailer;
  baseUrl: string;
  now?: () => number;
  /** Owners of the site. When set, only they and the hosts they approve can start games, and sign-in links go only to people already known. */
  adminEmails?: string[];
  /** Most emails sent per day (UTC). Protects the sending account from floods. */
  dailyMailCap?: number;
  /** Where end-of-game summaries come from; TypeScript only unless set. */
  summaries?: SummaryClient;
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const pad = (n: number) => String(n).padStart(14, '0');
export const normEmail = (e: string) => e.trim().toLowerCase();

const DIGEST_HOUR = 8;

/** Events a replay needs to move pieces around; dice, decks and item shuffling are left out. */
const REPLAY_EVENTS = new Set([
  'moved', 'door_opened', 'building_opened', 'zombie_moved', 'zombie_spawned', 'zombie_killed', 'zombie_attacked',
  'survivor_died', 'objective_taken', 'zombie_phase_start', 'zombie_step', 'surge_activation', 'turn_started',
  'round_started', 'wounded', 'game_won', 'game_lost',
]);
/** A valid card id, so client-side dry runs of the zombie phase do not throw. */
const SPAWN_PLACEHOLDER = SPAWN_CARDS[0]!.id;

/** Local calendar date (YYYY-MM-DD) and hour in an IANA timezone. */
export function localTime(ms: number, tz: string): { date: string; hour: number } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' })
      .formatToParts(ms)
      .map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

export function activeOwner(state: GameState): string | null {
  if (state.status !== 'active') return null;
  const id = state.turnOrder[state.turnIndex];
  return (id && state.survivors[id]?.owner) || null;
}

/** What a viewer may see: deck sizes only, no deck order, no seed, hidden markers masked, a pending search only for its owner. */
export function redact(state: GameState, viewerId: string): GameState {
  const s = structuredClone(state);
  // Same length (so client-side previews behave), no information about order.
  s.searchDeck = s.searchDeck.map((_, i) => ({ id: 'hidden' + i, item: 'wound' as const }));
  s.spawnDeck = s.spawnDeck.map(() => SPAWN_PLACEHOLDER);
  s.rng = 0;
  if (s.pending && activeOwner(state) !== viewerId) s.pending = null;
  for (const tok of Object.values(s.objectives)) if (tok.hidden) tok.kind = 'supplies';
  return s;
}

export class Service {
  private locks = new Map<string, Promise<unknown>>();
  readonly store: Store;
  readonly mailer: Mailer;
  readonly baseUrl: string;
  readonly now: () => number;
  private admins: Set<string>;
  private mailCap: number;
  private summaries: SummaryClient;
  /** Work still running after its request answered (shadow summary checks). */
  private background = new Set<Promise<void>>();

  constructor(d: Deps) {
    this.summaries = d.summaries ?? new SummaryClient({ mode: 'off' });
    this.admins = new Set((d.adminEmails ?? []).map(normEmail).filter(Boolean));
    this.mailCap = d.dailyMailCap ?? 200;
    this.store = d.store;
    this.mailer = d.mailer;
    this.baseUrl = d.baseUrl.replace(/\/$/, '');
    this.now = d.now ?? Date.now;
  }

  /** Serialises work per game so two requests never read-modify-write the same game. */
  private lock<T>(gameId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(gameId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.locks.set(gameId, run.catch(() => undefined));
    return run;
  }

  /** Resolves once all background work has finished. For tests, and for a clean shutdown. */
  async settle(): Promise<void> {
    while (this.background.size) await Promise.all([...this.background]);
  }

  /** Runs `p` without anyone waiting for it, but remembered so `settle` can. `p` must not reject. */
  private inBackground(p: Promise<void>): void {
    this.background.add(p);
    void p.then(() => this.background.delete(p));
  }

  /** Saves a shadow check once Java has answered, long after the game ended. */
  private async recordSummaryCheck(gameId: string, later: Promise<ShadowCheck>): Promise<void> {
    const check = await later;
    try {
      // Take the lock like any other change: a move or host action may be saving this game right now.
      await this.lock(gameId, async () => {
        const g = await this.getGame(gameId);
        g.summaryCheck = check;
        await this.saveGame(g);
      });
    } catch (e) {
      console.error(`saving the summary check for game ${gameId} failed:`, (e as Error).message);
    }
  }

  // ---- users and auth ----

  async userByEmail(email: string): Promise<User | undefined> {
    const e = normEmail(email);
    return (await this.store.list<User>('users')).find((u) => u.email === e);
  }

  async ensureUser(email: string): Promise<User> {
    const e = normEmail(email);
    if (!EMAIL_RE.test(e)) throw new HttpError(400, 'invalid email');
    const found = await this.userByEmail(e);
    if (found) return found;
    const u: User = { id: randomUUID(), email: e, name: e.split('@')[0] ?? e, createdAt: this.now() };
    await this.store.put('users', u.id, u);
    return u;
  }

  // ---- who may host (owner-managed) ----

  /** True once ADMIN_EMAILS is set. Until then the site stays open, as before. */
  get restricted(): boolean {
    return this.admins.size > 0;
  }

  isAdmin(u: { email: string }): boolean {
    return this.admins.has(normEmail(u.email));
  }

  async canHost(u: { email: string }): Promise<boolean> {
    if (!this.restricted || this.isAdmin(u)) return true;
    const h = await this.store.get<HostDoc>('hosts', normEmail(u.email));
    return !!h && h.active;
  }

  private requireAdmin(u: User): void {
    if (!this.isAdmin(u)) throw new HttpError(403, 'only the site owner can do that');
  }

  async listHosts(admin: User): Promise<{ admins: string[]; hosts: { email: string; addedAt: number }[] }> {
    this.requireAdmin(admin);
    const hosts = (await this.store.list<HostDoc>('hosts')).filter((h) => h.active && !this.admins.has(h.email));
    return { admins: [...this.admins], hosts: hosts.map((h) => ({ email: h.email, addedAt: h.addedAt })).sort((a, b) => a.email.localeCompare(b.email)) };
  }

  async addHost(admin: User, email: string): Promise<void> {
    this.requireAdmin(admin);
    const e = normEmail(email ?? '');
    if (!EMAIL_RE.test(e)) throw new HttpError(400, 'invalid email');
    await this.store.put<HostDoc>('hosts', e, { email: e, addedAt: this.now(), addedBy: admin.id, active: true });
  }

  async removeHost(admin: User, email: string): Promise<void> {
    this.requireAdmin(admin);
    const e = normEmail(email ?? '');
    const h = await this.store.get<HostDoc>('hosts', e);
    if (h) await this.store.put<HostDoc>('hosts', e, { ...h, active: false });
  }

  async getUser(id: string): Promise<User> {
    const u = await this.store.get<User>('users', id);
    if (!u) throw new HttpError(404, 'no such user');
    return u;
  }

  async setName(userId: string, name: string): Promise<User> {
    const u = await this.getUser(userId);
    const n = (name ?? '').trim().slice(0, 40);
    if (!n) throw new HttpError(400, 'name required');
    u.name = n;
    await this.store.put('users', u.id, u);
    return u;
  }

  async setTimezone(userId: string, tz: string): Promise<User> {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
    } catch {
      throw new HttpError(400, 'unknown timezone');
    }
    const u = await this.getUser(userId);
    u.tz = tz;
    await this.store.put('users', u.id, u);
    return u;
  }

  private safeNext(next: string | undefined): string {
    return next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
  }

  /** Creates a single-use token and returns the link to put in an email. */
  private async loginLink(email: string, next: string, ttl: number, reusable = false): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    const t: LoginToken = {
      hash: sha(token),
      email: normEmail(email),
      expires: this.now() + ttl,
      used: false,
      reusable,
      next: this.safeNext(next),
      createdAt: this.now(),
    };
    await this.store.put('tokens', t.hash, t);
    return `${this.baseUrl}/api/auth/verify?token=${token}`;
  }

  async requestLogin(email: string, next?: string): Promise<void> {
    const e = normEmail(email ?? '');
    if (!EMAIL_RE.test(e)) throw new HttpError(400, 'invalid email');
    // Strangers get the same answer but no email, so the site cannot be used to mail arbitrary addresses.
    if (this.restricted && !(await this.userByEmail(e)) && !(await this.canHost({ email: e }))) return;
    const recent = (await this.store.list<LoginToken>('tokens')).filter(
      (t) => t.email === e && !t.reusable && t.createdAt > this.now() - HOUR,
    );
    if (recent.length >= 5) throw new HttpError(429, 'too many sign-in requests; try again later');
    const link = await this.loginLink(e, next ?? '/', LOGIN_TTL);
    await this.mail(e, 'Your Deadbolt sign-in link', {
      title: 'Sign in to Deadbolt',
      paragraphs: ['Press the button to sign in. The link works once and expires in 30 minutes.', 'If you did not ask for this, you can ignore this email.'],
      button: { label: 'Sign in', url: link },
      preheader: 'Your one-time sign-in link',
    });
  }

  /** Where a link was meant to go, even when it can no longer be used (so the sign-in page can pick up from there). */
  async linkTarget(token: string): Promise<string | undefined> {
    return (await this.store.get<LoginToken>('tokens', sha(token)))?.next;
  }

  /** Consumes a token; returns a session id (cookie value) and the page to land on. */
  async verifyLogin(token: string): Promise<{ session: string; next: string }> {
    const t = await this.store.get<LoginToken>('tokens', sha(token));
    if (!t || (t.used && !t.reusable) || t.expires < this.now()) throw new HttpError(400, 'this link is invalid or has expired');
    if (!t.reusable) {
      t.used = true;
      await this.store.put('tokens', t.hash, t);
    }
    const user = await this.ensureUser(t.email);
    const session = randomBytes(32).toString('base64url');
    const s: Session = { hash: sha(session), userId: user.id, expires: this.now() + SESSION_TTL };
    await this.store.put('sessions', s.hash, s);
    return { session, next: t.next };
  }

  async userForSession(session: string | undefined): Promise<User | undefined> {
    if (!session) return undefined;
    const s = await this.store.get<Session>('sessions', sha(session));
    if (!s || s.expires < this.now()) return undefined;
    return this.store.get<User>('users', s.userId);
  }

  async logout(session: string | undefined): Promise<void> {
    if (!session) return;
    const s = await this.store.get<Session>('sessions', sha(session));
    if (s) await this.store.put('sessions', s.hash, { ...s, expires: 0 });
  }

  // ---- games ----

  async getGame(id: string): Promise<Game> {
    const g = await this.store.get<Game>('games', id);
    if (!g) throw new HttpError(404, 'no such game');
    return g;
  }

  private saveGame(g: Game): Promise<void> {
    return this.store.put('games', g.id, g);
  }

  private member(g: Game, userId: string): Member | undefined {
    return g.members.find((m) => m.userId === userId);
  }

  private requireMember(g: Game, userId: string): Member {
    const m = this.member(g, userId);
    if (!m) throw new HttpError(404, 'no such game'); // do not reveal that it exists
    return m;
  }

  private requireHost(g: Game, userId: string): void {
    if (this.requireMember(g, userId).role !== 'host') throw new HttpError(403, 'host only');
  }

  async createGame(
    host: User,
    input: {
      name: string;
      players: { email: string; charIds?: string[] }[];
      /** Survivors the host wants for themself; the rest are handed out automatically. */
      hostCharIds?: string[];
      survivorsPerPlayer?: number;
      scenarioId?: string;
    },
  ): Promise<Game> {
    if (!(await this.canHost(host))) throw new HttpError(403, 'only approved hosts can start games; ask the site owner to add you');
    const name = (input.name ?? '').trim().slice(0, 60);
    if (!name) throw new HttpError(400, 'game name required');
    const per = input.survivorsPerPlayer ?? 1;
    const invited = (input.players ?? []).map((p) => ({ ...p, email: normEmail(p.email) }));
    if (invited.some((p) => p.email === host.email)) throw new HttpError(400, 'you are added automatically; remove your own email from the invites');
    const others = invited;
    // The host is always seat 1; other players follow in the order given.
    const emails = [host.email, ...others.map((p) => p.email)];
    if (new Set(emails).size !== emails.length) throw new HttpError(400, 'duplicate player');
    if (emails.length > 6) throw new HttpError(400, 'at most 6 players');
    if (!Number.isInteger(per) || per < 1 || emails.length * per > 6)
      throw new HttpError(400, 'at most 6 survivors in total');
    const chosen = new Map<string, string[] | undefined>([[host.email, input.hostCharIds], ...others.map((p) => [p.email, p.charIds] as const)]);
    const known = new Set(CHARACTERS.map((c) => c.id));
    const picks = [...chosen.values()].map((l) => l ?? []);
    if (picks.some((l) => !Array.isArray(l) || l.length > per)) throw new HttpError(400, 'too many survivors chosen for one player');
    const all = picks.flat();
    if (all.some((c) => !known.has(c))) throw new HttpError(400, 'unknown character');
    if (new Set(all).size !== all.length) throw new HttpError(400, 'each survivor can only be chosen once');
    const taken = new Set(all);
    const pool = CHARACTERS.map((c) => c.id).filter((id) => !taken.has(id));
    const members: Member[] = [];
    for (const email of emails) {
      const user = await this.ensureUser(email);
      const charIds = [...(chosen.get(email) ?? [])];
      while (charIds.length < per) {
        const next = pool.shift();
        if (!next) throw new HttpError(400, 'not enough characters');
        charIds.push(next);
      }
      const isHost = email === host.email;
      members.push({
        userId: user.id,
        role: isHost ? 'host' : 'player',
        status: isHost ? 'joined' : 'invited',
        charIds,
        lastSeenSeq: 0,
      });
    }
    const g: Game = {
      id: randomUUID(),
      name,
      scenarioId: input.scenarioId ?? 'long_block',
      status: 'lobby',
      hostId: host.id,
      members,
      seed: randomInt(1, 2 ** 31 - 1),
      state: null,
      seq: 0,
      activeOwner: null,
      turnKey: 0,
      activeSince: null,
      settings: { nudgeHours: DEFAULT_NUDGE_HOURS },
      createdAt: this.now(),
    };
    await this.saveGame(g);
    for (const m of members) {
      if (m.status === 'joined') continue;
      const u = await this.getUser(m.userId);
      const link = await this.loginLink(u.email, `/games/${g.id}`, MAIL_LINK_TTL, true);
      await this.mail(u.email, `${host.name} invited you to play "${g.name}"`, {
        title: `${host.name} invited you to a game`,
        paragraphs: [
          `You are invited to play "${g.name}", a cooperative zombie survival game. You play at your own pace: when it is your turn, you get an email.`,
          'Open the game to join and see who is playing.',
        ],
        button: { label: 'Open the game and join', url: link },
        preheader: `Join "${g.name}" on Deadbolt`,
      });
    }
    return g;
  }

  async join(gameId: string, userId: string): Promise<Game> {
    return this.lock(gameId, async () => {
      const g = await this.getGame(gameId);
      const m = this.requireMember(g, userId);
      if (g.status === 'abandoned') throw new HttpError(409, 'this game was cancelled');
      m.status = 'joined';
      await this.saveGame(g);
      return g;
    });
  }

  async start(gameId: string, userId: string): Promise<Game> {
    return this.lock(gameId, async () => {
      const g = await this.getGame(gameId);
      this.requireHost(g, userId);
      if (g.status !== 'lobby') throw new HttpError(409, 'game already started');
      if (g.members.some((m) => m.status !== 'joined')) throw new HttpError(409, 'waiting for players to join');
      const { state, events } = createGame({
        scenarioId: g.scenarioId,
        seed: g.seed,
        survivors: g.members.flatMap((m) => m.charIds.map((charId) => ({ charId, owner: m.userId }))),
      });
      g.state = state;
      g.status = 'active';
      await this.append(g, userId, 'host', { type: 'start', rulesVersion: RULES_VERSION }, events);
      await this.afterChange(g);
      return g;
    });
  }

  private async append(g: Game, actor: string, kind: LogEntry['kind'], action: unknown, events: GameEvent[]) {
    g.seq += 1;
    const e: LogEntry = { gameId: g.id, seq: g.seq, at: this.now(), actor, kind, action, events };
    await this.store.put('log', `${g.id}:${String(g.seq).padStart(8, '0')}`, e);
  }

  async log(gameId: string, since = 0): Promise<LogEntry[]> {
    const all = await this.store.list<LogEntry>('log', `${gameId}:`);
    return all.filter((e) => e.seq > since);
  }

  /** Updates status and, when the active owner changed, starts a new turn clock and queues emails. */
  private async afterChange(g: Game): Promise<void> {
    const st = g.state;
    if (!st) return;
    if (st.status !== 'active') {
      g.status = st.status;
      g.replayToken ??= randomBytes(16).toString('base64url');
      g.activeOwner = null;
      g.activeSince = null;
      let later: Promise<ShadowCheck> | undefined;
      if (!g.summary) {
        // Worked out once, here, and saved: game views and the email read the saved copy.
        const events = (await this.log(g.id)).flatMap((e) => e.events);
        const r = await this.summaries.summarize(summaryInput(st, events), g.id);
        g.summary = r.summary;
        g.summarySource = r.source;
        if (r.check) g.summaryCheck = r.check;
        later = r.later;
      }
      const notify = !g.endMailed;
      g.endMailed = true;
      await this.saveGame(g);
      // Not awaited: we hold this game's lock, and the check takes the lock itself when Java answers.
      if (later) this.inBackground(this.recordSummaryCheck(g.id, later));
      if (notify) await this.mailGameOver(g);
      return;
    }
    const owner = activeOwner(st);
    if (owner !== g.activeOwner) {
      g.activeOwner = owner;
      g.turnKey += 1;
      g.activeSince = this.now();
      // A solo game has nobody else to wait for, so no "your turn" emails or nudges.
      const solo = new Set(g.members.map((m) => m.userId)).size === 1;
      if (owner && !solo) await this.queueTurnJobs(g, owner);
    }
    await this.saveGame(g);
  }

  /** Totals for a finished game; null while it is still running. Games that ended before summaries were saved are worked out again in TypeScript. */
  private async summaryFor(g: Game): Promise<GameSummary | null> {
    if (!g.state || g.state.status === 'active') return null;
    if (g.summary) return g.summary;
    const events = (await this.log(g.id)).flatMap((e) => e.events);
    return summarizeGame(g.state, events);
  }

  /** Tells every player the game is over, with the numbers. A solo player was there, so nothing is sent. */
  private async mailGameOver(g: Game): Promise<void> {
    const people = [...new Set(g.members.filter((m) => m.status === 'joined').map((m) => m.userId))];
    if (people.length < 2) return;
    const sum = await this.summaryFor(g);
    if (!sum) return;
    const users = new Map<string, User>();
    for (const id of people) users.set(id, await this.getUser(id));
    const won = sum.outcome === 'won';
    const first = (id: string) => (CHARACTERS.find((c) => c.id === id)?.name ?? id).split(' ')[0];
    const items = sum.survivors.map((v) => {
      const bits = [`level ${v.level}`, `${v.killTotal} zombie${v.killTotal === 1 ? '' : 's'} killed`];
      const took = v.objectives.filter((k) => k !== null);
      if (took.length) bits.push(`took ${took.join(', ')}`);
      if (!v.alive) bits.push('fell');
      return `${first(v.charId)} (${users.get(v.owner)?.name ?? 'player'}): ${bits.join(', ')}`;
    });
    const title = won ? 'You made it out!' : 'The block is lost';
    for (const id of people) {
      const user = users.get(id)!;
      try {
        const link = await this.loginLink(user.email, `/games/${g.id}`, MAIL_LINK_TTL, true);
        await this.mail(user.email, `[${g.name}] ${title}`, {
          title,
          paragraphs: [
            won
              ? `The survivors in "${g.name}" escaped in round ${sum.rounds}. ${sum.killTotal} zombies were put down along the way.`
              : `The survivors in "${g.name}" fell in round ${sum.rounds} after putting down ${sum.killTotal} zombies.`,
          ],
          items,
          button: { label: 'See the game summary', url: link },
          preheader: `"${g.name}" is over`,
        });
      } catch (e) {
        console.error(`game-over email for game ${g.id} failed:`, (e as Error).message);
      }
    }
  }

  private async queueTurnJobs(g: Game, userId: string): Promise<void> {
    const at = this.now();
    const job = (type: EmailJob['type'], sendAt: number, to: string, n?: number): Promise<void> => {
      const j: EmailJob = { id: randomUUID(), gameId: g.id, userId: to, type, sendAt, turnKey: g.turnKey, ...(n ? { n } : {}) };
      return this.store.put('jobs', `${pad(sendAt)}:${j.id}`, j);
    };
    await job('turn', at, userId);
    const hours = g.settings.nudgeHours;
    for (const [i, h] of hours.entries()) await job('nudge', at + h * HOUR, userId, i + 1);
    const last = hours[hours.length - 1];
    if (last !== undefined) await job('host_prompt', at + last * HOUR, g.hostId);
  }

  /** Sends due emails. Safe to call often (an external cron pings this). */
  async runJobs(): Promise<{ sent: number; skipped: number }> {
    const now = this.now();
    let sent = 0;
    let skipped = 0;
    for (const j of await this.store.list<EmailJob>('jobs')) {
      if (j.sentAt || j.skipped || j.sendAt > now) continue;
      const g = await this.store.get<Game>('games', j.gameId);
      const key = `${pad(j.sendAt)}:${j.id}`;
      if (!g || g.status !== 'active' || g.turnKey !== j.turnKey) {
        await this.store.put('jobs', key, { ...j, skipped: true });
        skipped += 1;
        continue;
      }
      try {
        await this.sendJob(j, g);
      } catch (e) {
        console.error(`email job ${j.type} for game ${j.gameId} failed, will retry:`, (e as Error).message);
        continue;
      }
      await this.store.put('jobs', key, { ...j, sentAt: now });
      sent += 1;
    }
    sent += await this.runDigests();
    return { sent, skipped };
  }

  /**
   * Daily digest: from 8 AM in each player's timezone, at most once per local
   * day, and only if other people did something in their games since the last one.
   */
  private async runDigests(): Promise<number> {
    const now = this.now();
    const games = await this.store.list<Game>('games');
    let sent = 0;
    for (const u of await this.store.list<User>('users')) {
      const { date, hour } = localTime(now, u.tz ?? 'UTC');
      if (hour < DIGEST_HOUR || u.digest?.date === date) continue;
      const seqs = { ...(u.digest?.seqs ?? {}) };
      const lines: string[] = [];
      for (const g of games.filter((x) => x.status !== 'abandoned' && x.members.some((m) => m.userId === u.id))) {
        const log = (await this.log(g.id, seqs[g.id] ?? 0)).filter((e) => e.actor !== u.id);
        seqs[g.id] = g.seq;
        const acts = log.filter((e) => e.kind === 'action').length;
        const host = log.filter((e) => e.kind === 'host' && (e.action as { type: string }).type !== 'start').length;
        // Nothing new by others: skip, finished games included (they already got their game-over email).
        if (!acts && !host) continue;
        const bits = [`${acts} action${acts === 1 ? '' : 's'} by others`];
        if (host) bits.push(`${host} host change${host === 1 ? '' : 's'}`);
        if (g.status === 'won' || g.status === 'lost') bits.push(`game ${g.status}`);
        if (g.activeOwner === u.id) bits.push('IT IS YOUR TURN');
        lines.push(`- ${g.name} (round ${g.state?.round ?? 0}): ${bits.join(', ')}`);
      }
      if (!lines.length) continue;
      const link = await this.loginLink(u.email, '/', MAIL_LINK_TTL, true);
      await this.mail(u.email, 'Deadbolt: what happened in your games', {
        title: 'What happened in your games',
        paragraphs: ['Here is what has changed since your last summary.'],
        items: lines.map((l) => l.replace(/^- /, '')),
        button: { label: 'Open Deadbolt', url: link },
        preheader: 'A summary of your games',
      });
      u.digest = { date, seqs };
      await this.store.put('users', u.id, u);
      sent += 1;
    }
    return sent;
  }

  private async sendJob(j: EmailJob, g: Game): Promise<void> {
    const user = await this.getUser(j.userId);
    const active = g.activeOwner ? await this.getUser(g.activeOwner) : undefined;
    const link = await this.loginLink(user.email, `/games/${g.id}`, MAIL_LINK_TTL, true);
    const round = g.state?.round ?? 1;
    if (j.type === 'turn') {
      await this.mail(user.email, `[${g.name}] Your turn - round ${round}`, {
        title: 'It is your turn',
        paragraphs: [`The group is waiting on you in "${g.name}" (round ${round}).`],
        button: { label: 'Take your turn', url: link },
        preheader: `Your turn in "${g.name}"`,
      });
    } else if (j.type === 'nudge') {
      await this.mail(user.email, `[${g.name}] Reminder: the group is waiting on you`, {
        title: 'The group is waiting on you',
        paragraphs: [`Your turn in "${g.name}" has been waiting since ${new Date(g.activeSince ?? 0).toUTCString()}.`],
        button: { label: 'Take your turn', url: link },
        preheader: `Your turn in "${g.name}" is waiting`,
      });
    } else {
      const who = active?.name ?? 'A player';
      await this.mail(user.email, `[${g.name}] ${who} has not moved - skip or hand over?`, {
        title: `${who} has not moved`,
        paragraphs: [`${who} has not taken their turn after the last reminder in "${g.name}".`, 'As host, you can skip their turn or hand their survivor to someone else.'],
        button: { label: 'Open the game', url: link },
        preheader: `${who} has not taken their turn`,
      });
    }
  }

  // ---- playing ----

  async listGames(userId: string) {
    const games = (await this.store.list<Game>('games')).filter((g) => this.member(g, userId));
    const unread = await Promise.all(games.map(async (g) => this.unreadIn(await this.chatList(g.id), this.member(g, userId)!, userId)));
    return games.map((g, i) => ({
      chatUnread: unread[i]!,
      id: g.id,
      name: g.name,
      status: g.status,
      round: g.state?.round ?? 0,
      yourTurn: g.activeOwner === userId,
      activeSince: g.activeSince,
      updated: g.seq,
      replay: g.replayToken,
    }));
  }

  async view(gameId: string, userId: string, since?: number) {
    const g = await this.getGame(gameId);
    const me = this.requireMember(g, userId);
    const from = since ?? me.lastSeenSeq;
    const users = new Map<string, User>();
    for (const m of g.members) users.set(m.userId, await this.getUser(m.userId));
    const isHost = me.role === 'host';
    return {
      game: {
        id: g.id,
        name: g.name,
        status: g.status,
        hostId: g.hostId,
        activeOwner: g.activeOwner,
        activeSince: g.activeSince,
        seq: g.seq,
        settings: g.settings,
        replay: g.replayToken,
        summary: await this.summaryFor(g),
        members: g.members.map((m) => ({
          userId: m.userId,
          name: users.get(m.userId)?.name,
          // Emails are visible only to the host who invited them.
          ...(isHost ? { email: users.get(m.userId)?.email } : {}),
          role: m.role,
          status: m.status,
          charIds: m.charIds,
        })),
      },
      you: { userId, role: me.role },
      state: g.state ? redact(g.state, userId) : null,
      legal: this.legalFor(g, userId),
      recap: (await this.log(gameId, from)).map(({ seq, at, actor, kind, action, events }) => ({
        seq, at, actor, kind, action, events,
      })),
    };
  }

  // ---- chat (never sends email) ----

  private async chatList(gameId: string): Promise<ChatMessage[]> {
    return (await this.store.list<ChatMessage>('chat', `${gameId}:`)).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  }

  private unreadIn(all: ChatMessage[], m: Member, userId: string): number {
    return all.filter((c) => c.userId !== userId && c.at > (m.chatSeenAt ?? 0)).length;
  }

  /** Messages newer than `since` (all of the latest 200 when omitted) plus how many you have not read. */
  async chat(gameId: string, userId: string, since = 0): Promise<{ messages: ChatMessage[]; unread: number }> {
    const g = await this.getGame(gameId);
    const m = this.requireMember(g, userId);
    const all = await this.chatList(gameId);
    return { messages: all.filter((c) => c.at > since).slice(-200), unread: this.unreadIn(all, m, userId) };
  }

  async postChat(gameId: string, userId: string, text: unknown): Promise<ChatMessage> {
    const g = await this.getGame(gameId);
    this.requireMember(g, userId);
    if (g.status === 'abandoned') throw new HttpError(400, 'this game was cancelled');
    const t = typeof text === 'string' ? text.replace(/\r\n/g, '\n').trim() : '';
    if (!t) throw new HttpError(400, 'write a message first');
    if (t.length > CHAT_MAX) throw new HttpError(400, `messages can be at most ${CHAT_MAX} characters`);
    const now = this.now();
    const mine = (await this.chatList(gameId)).filter((c) => c.userId === userId && c.at > now - 60_000);
    if (mine.length >= 15) throw new HttpError(429, 'slow down a little');
    // Keep ids strictly increasing in time so two messages in the same millisecond keep their order.
    const last = mine[mine.length - 1];
    const at = last && last.at >= now ? last.at + 1 : now;
    const msg: ChatMessage = { id: `${String(at).padStart(14, '0')}-${randomBytes(3).toString('hex')}`, gameId, userId, at, text: t };
    await this.store.put('chat', `${gameId}:${msg.id}`, msg);
    return msg;
  }

  async chatSeen(gameId: string, userId: string, at: number): Promise<void> {
    await this.lock(gameId, async () => {
      const g = await this.getGame(gameId);
      const m = this.requireMember(g, userId);
      const upTo = Number(at) || 0;
      if (upTo > (m.chatSeenAt ?? 0)) {
        m.chatSeenAt = upTo;
        await this.saveGame(g);
      }
    });
  }

  async markSeen(gameId: string, userId: string, seq: number): Promise<void> {
    await this.lock(gameId, async () => {
      const g = await this.getGame(gameId);
      const m = this.requireMember(g, userId);
      m.lastSeenSeq = Math.max(m.lastSeenSeq, Math.min(Number(seq) || 0, g.seq));
      await this.saveGame(g);
    });
  }

  /** Legal actions are computed against the full state, since the client only has a redacted one. */
  private legalFor(g: Game, userId: string): Action[] {
    return g.state && g.state.status === 'active' && g.activeOwner === userId ? legalActions(g.state, userId) : [];
  }

  async legal(gameId: string, userId: string): Promise<Action[]> {
    const g = await this.getGame(gameId);
    this.requireMember(g, userId);
    return this.legalFor(g, userId);
  }

  /**
   * Applies a batch of actions in order, all or nothing. The client batches
   * the reversible steps it previewed locally with the step that needs the
   * server's dice or decks.
   */
  async act(gameId: string, userId: string, actions: Action[]) {
    return this.lock(gameId, async () => {
      const g = await this.getGame(gameId);
      this.requireMember(g, userId);
      if (g.status !== 'active' || !g.state) throw new HttpError(409, 'game is not running');
      if (!Array.isArray(actions) || actions.length === 0 || actions.length > 40) throw new HttpError(400, 'actions required');
      let st = g.state;
      const done: { action: Action; events: GameEvent[] }[] = [];
      for (const [i, action] of actions.entries()) {
        if (!action || typeof action.type !== 'string') throw new HttpError(400, 'action required');
        if (activeOwner(st) !== userId) throw new HttpError(403, 'not your turn');
        const r = applyAction(st, action);
        if (!r.ok) throw new HttpError(422, actions.length > 1 ? `action ${i + 1}: ${r.error}` : r.error);
        st = r.state;
        done.push({ action, events: r.events });
      }
      g.state = st;
      for (const d of done) await this.append(g, userId, 'action', d.action, d.events);
      await this.afterChange(g);
      return {
        events: done.flatMap((d) => d.events),
        seq: g.seq,
        replay: g.replayToken,
        summary: await this.summaryFor(g),
        state: redact(st, userId),
        legal: this.legalFor(g, userId),
      };
    });
  }

  /**
   * A finished game's replay for anyone holding the link: the starting position, every step's board
   * events, and the final state. Shows display names only (never emails) and no seed or deck order.
   */
  async replay(token: string) {
    const g = (await this.store.list<Game>('games')).find((x) => x.replayToken && x.replayToken === token);
    if (!g || !g.state || (g.status !== 'won' && g.status !== 'lost')) throw new HttpError(404, 'no such replay');
    const names = new Map<string, string>();
    for (const m of g.members) names.set(m.userId, (await this.getUser(m.userId)).name);
    const initial = createGame({
      scenarioId: g.scenarioId,
      seed: g.seed,
      survivors: g.members.flatMap((m) => m.charIds.map((charId) => ({ charId, owner: m.userId }))),
    }).state;
    const steps = (await this.log(g.id))
      .map((e) => ({ events: e.events.filter((ev) => REPLAY_EVENTS.has(ev.type)) }))
      .filter((st) => st.events.length > 0);
    return {
      title: g.name,
      outcome: g.status,
      players: g.members.map((m) => ({ name: names.get(m.userId), charIds: m.charIds })),
      initial: redact(initial, ''),
      steps,
      final: redact(g.state, ''),
    };
  }

  // ---- host controls ----

  /** The active survivor holds position and the turn ends. */
  async skipTurn(gameId: string, hostId: string) {
    return this.lock(gameId, async () => {
      const g = await this.getGame(gameId);
      this.requireHost(g, hostId);
      if (g.status !== 'active' || !g.state) throw new HttpError(409, 'game is not running');
      let st = g.state;
      const events: GameEvent[] = [];
      if (st.pending) {
        const p = applyAction(st, { type: 'resolve_search', keep: null });
        if (!p.ok) throw new HttpError(422, p.error);
        st = p.state;
        events.push(...p.events);
      }
      const r = applyAction(st, { type: 'end_turn' });
      if (!r.ok) throw new HttpError(422, r.error);
      g.state = r.state;
      events.push(...r.events);
      await this.append(g, hostId, 'host', { type: 'skip', owner: g.activeOwner }, events);
      await this.afterChange(g);
      await this.notifyAll(g, `[${g.name}] Turn skipped by the host`, `The host skipped a turn in "${g.name}".`);
      return { seq: g.seq };
    });
  }

  async handover(gameId: string, hostId: string, charId: string, toUserId: string) {
    return this.lock(gameId, async () => {
      const g = await this.getGame(gameId);
      this.requireHost(g, hostId);
      if (g.status !== 'active' || !g.state) throw new HttpError(409, 'game is not running');
      const sv = g.state.survivors[charId];
      const to = this.member(g, toUserId);
      if (!sv || !sv.alive) throw new HttpError(404, 'no such living survivor');
      if (!to || to.status !== 'joined') throw new HttpError(404, 'no such player');
      const from = this.member(g, sv.owner);
      if (from) from.charIds = from.charIds.filter((c) => c !== charId);
      to.charIds.push(charId);
      sv.owner = toUserId;
      await this.append(g, hostId, 'host', { type: 'handover', charId, from: from?.userId, to: toUserId }, []);
      await this.afterChange(g);
      await this.notifyAll(g, `[${g.name}] A survivor changed hands`, `The host handed a survivor to another player in "${g.name}".`);
      return { seq: g.seq };
    });
  }

  /** The host ends the game for everyone. Allowed in the lobby and mid-game; ended games are left alone. */
  async cancelGame(gameId: string, hostId: string) {
    return this.lock(gameId, async () => {
      const g = await this.getGame(gameId);
      this.requireHost(g, hostId);
      if (g.status !== 'lobby' && g.status !== 'active') throw new HttpError(409, 'game already ended');
      g.status = 'abandoned';
      g.activeOwner = null;
      g.activeSince = null;
      await this.append(g, hostId, 'host', { type: 'cancel' }, []);
      await this.saveGame(g);
      for (const m of g.members) {
        if (m.userId === hostId) continue;
        const u = await this.getUser(m.userId);
        await this.mail(u.email, `[${g.name}] The game was cancelled`, { title: 'Game cancelled', paragraphs: [`The host cancelled "${g.name}". No more turns will be taken.`] });
      }
      return { seq: g.seq };
    });
  }

  async transferHost(gameId: string, hostId: string, toUserId: string) {
    return this.lock(gameId, async () => {
      const g = await this.getGame(gameId);
      this.requireHost(g, hostId);
      const to = this.member(g, toUserId);
      if (!to || to.status !== 'joined') throw new HttpError(404, 'no such player');
      this.requireMember(g, hostId).role = 'player';
      to.role = 'host';
      g.hostId = toUserId;
      await this.append(g, hostId, 'host', { type: 'transfer_host', to: toUserId }, []);
      await this.saveGame(g);
      await this.notifyAll(g, `[${g.name}] New host`, `The host role in "${g.name}" moved to a new player.`);
      return { seq: g.seq };
    });
  }

  async setNudges(gameId: string, hostId: string, hours: number[]) {
    return this.lock(gameId, async () => {
      const g = await this.getGame(gameId);
      this.requireHost(g, hostId);
      if (!Array.isArray(hours) || hours.length > 5 || hours.some((h) => !Number.isFinite(h) || h < 1 || h > 24 * 60))
        throw new HttpError(400, 'nudge hours must be up to 5 numbers between 1 and 1440');
      g.settings.nudgeHours = [...hours].sort((a, b) => a - b);
      await this.saveGame(g);
      return g.settings;
    });
  }

  /** Host-pressed nudge: an immediate reminder to whoever is up. */
  async nudgeNow(gameId: string, hostId: string): Promise<void> {
    return this.lock(gameId, async () => {
      const g = await this.getGame(gameId);
      this.requireHost(g, hostId);
      if (g.status !== 'active' || !g.activeOwner) throw new HttpError(409, 'nobody is up');
      await this.sendJob(
        { id: randomUUID(), gameId: g.id, userId: g.activeOwner, type: 'nudge', sendAt: this.now(), turnKey: g.turnKey },
        g,
      );
    });
  }

  private async notifyAll(g: Game, subject: string, message: string): Promise<void> {
    for (const m of g.members) {
      const u = await this.getUser(m.userId);
      await this.mail(u.email, subject, {
        title: subject.replace(/^\[[^\]]*\]\s*/, ''),
        paragraphs: [message],
        button: { label: 'Open the game', url: `${this.baseUrl}/games/${g.id}` },
      });
    }
  }

  /** Counts today's sends and refuses past the daily cap. Queued emails simply wait for tomorrow. */
  private async countMail(): Promise<void> {
    const key = 'mail-' + new Date(this.now()).toISOString().slice(0, 10);
    const d = (await this.store.get<{ n: number }>('meta', key)) ?? { n: 0 };
    if (d.n >= this.mailCap) throw new HttpError(429, 'the daily email limit was reached; try again tomorrow');
    await this.store.put('meta', key, { n: d.n + 1 });
  }

  /** Every email goes through here so they all share one look, with a plain-text twin. */
  private async mail(to: string, subject: string, c: EmailContent): Promise<void> {
    await this.countMail();
    return this.mailer.send({ to, subject, ...renderEmail({ ...c, baseUrl: this.baseUrl }) });
  }
}
