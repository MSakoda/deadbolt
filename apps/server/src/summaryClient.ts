import { isDeepStrictEqual } from 'node:util';
import { summarize, type GameSummary, type SummaryInput } from '@deadbolt/engine';

/**
 * Where game summaries come from.
 *  - off:    TypeScript only (the default). The Java service is never called.
 *  - shadow: TypeScript is the answer; Java is also asked, and any difference or failure is logged.
 *  - java:   Java is the answer; if it is down, slow or wrong-shaped, TypeScript is used instead.
 */
export type SummaryMode = 'off' | 'shadow' | 'java';
/** Which code produced a saved summary. `ts-fallback`: Java was asked and failed. */
export type SummarySource = 'ts' | 'java' | 'ts-fallback';
/** Shadow mode only: what Java said compared with TypeScript. `pending` until the background comparison finishes. */
export type ShadowCheck = 'pending' | 'match' | 'mismatch' | 'failed';

export interface SummaryResult {
  summary: GameSummary;
  source: SummarySource;
  check?: ShadowCheck;
  /**
   * Shadow mode only: the comparison with Java, still running. Nobody needs to wait for it; it never
   * rejects, and resolves to the final check. The game is already finished with `summary` by then.
   */
  later?: Promise<ShadowCheck>;
}

export interface SummaryConfig {
  mode: SummaryMode;
  /** Base URL of the Java service, e.g. http://localhost:8788. */
  url?: string;
  /** Shared secret, sent as the x-summary-secret header. */
  secret?: string;
  /** Give up on Java after this long. */
  timeoutMs?: number;
  /** Swappable for tests. */
  fetch?: typeof fetch;
  log?: (msg: string) => void;
}

/** java mode: a player's winning move waits for Java, so give up quickly. */
export const DEFAULT_TIMEOUT_MS = 3000;
/** shadow mode: nobody waits, so allow time for a sleeping service to start (Cloud Run cold start is about 7 s). */
export const SHADOW_TIMEOUT_MS = 30_000;
const MIN_SECRET = 16;
const MODES: SummaryMode[] = ['off', 'shadow', 'java'];

/** Reads SUMMARY_MODE, SUMMARY_URL, SUMMARY_SECRET and SUMMARY_TIMEOUT_MS. Throws on a bad setup so a deploy fails loudly instead of quietly. */
export function summaryConfigFromEnv(env: Record<string, string | undefined>): SummaryConfig {
  const mode = (env.SUMMARY_MODE ?? 'off').trim() as SummaryMode;
  if (!MODES.includes(mode)) throw new Error(`SUMMARY_MODE must be one of ${MODES.join(', ')}`);
  if (mode === 'off') return { mode };
  const url = env.SUMMARY_URL?.trim();
  const secret = env.SUMMARY_SECRET ?? '';
  if (!url) throw new Error(`SUMMARY_URL is required when SUMMARY_MODE=${mode}`);
  checkUrl(url);
  if (secret.length < MIN_SECRET) throw new Error(`SUMMARY_SECRET must be at least ${MIN_SECRET} characters when SUMMARY_MODE=${mode}`);
  const timeoutMs = env.SUMMARY_TIMEOUT_MS ? Number(env.SUMMARY_TIMEOUT_MS) : mode === 'shadow' ? SHADOW_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) throw new Error('SUMMARY_TIMEOUT_MS must be a whole number from 100 to 30000');
  return { mode, url, secret, timeoutMs };
}

/** The secret travels in a header, so it must not cross the internet unencrypted: https, or plain http only to this machine. */
function checkUrl(url: string): void {
  let u: URL;
  try { u = new URL(url); } catch { throw new Error('SUMMARY_URL is not a valid URL'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error('SUMMARY_URL must use https (plain http only for localhost)');
}

/** Why a call to Java did not give a usable summary. */
export class JavaSummaryError extends Error {}

export class SummaryClient {
  readonly mode: SummaryMode;
  private cfg: SummaryConfig;
  private log: (msg: string) => void;

  constructor(cfg: SummaryConfig) {
    if (cfg.mode !== 'off' && (!cfg.url || !cfg.secret)) throw new Error(`summary mode ${cfg.mode} needs a url and a secret`);
    this.cfg = cfg;
    this.mode = cfg.mode;
    this.log = cfg.log ?? ((m) => console.warn(m));
  }

  /** Never throws because of Java: every failure ends in the TypeScript answer. */
  async summarize(input: SummaryInput, gameId: string): Promise<SummaryResult> {
    if (this.mode === 'off') return { summary: summarize(input), source: 'ts' };

    if (this.mode === 'shadow') {
      // Answer now with TypeScript; ask Java without waiting for it.
      const ts = summarize(input);
      return { summary: ts, source: 'ts', check: 'pending', later: this.compare(input, ts, gameId) };
    }

    try {
      return { summary: await this.callJava(input), source: 'java' };
    } catch (e) {
      this.log(`summary: Java failed for game ${gameId} (${(e as Error).message}), using TypeScript`);
      return { summary: summarize(input), source: 'ts-fallback' };
    }
  }

  /** Shadow comparison. Never rejects: a failure is an answer ('failed'), logged like a mismatch. */
  private async compare(input: SummaryInput, ts: GameSummary, gameId: string): Promise<ShadowCheck> {
    try {
      const java = await this.callJava(input);
      if (isDeepStrictEqual(java, ts)) return 'match';
      this.log(`summary shadow: Java differs from TypeScript in game ${gameId} at ${differences(ts, java).join(', ')}`);
      return 'mismatch';
    } catch (e) {
      this.log(`summary shadow: Java failed for game ${gameId} (${(e as Error).message})`);
      return 'failed';
    }
  }

  /** One POST to the Java service. Resolves only with a well-formed summary for these survivors. */
  async callJava(input: SummaryInput): Promise<GameSummary> {
    const doFetch = this.cfg.fetch ?? fetch;
    const timeoutMs = this.cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let res: Response;
    let body: unknown;
    try {
      // One timer covers connecting, waiting and reading the body.
      const signal = AbortSignal.timeout(timeoutMs);
      res = await doFetch(new URL('/v1/summaries', this.cfg.url).href, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-summary-secret': this.cfg.secret! },
        body: JSON.stringify(input),
        signal,
      });
      if (!res.ok) throw new JavaSummaryError(`status ${res.status}`);
      body = await res.json();
    } catch (e) {
      if (e instanceof JavaSummaryError) throw e;
      const name = (e as Error)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') throw new JavaSummaryError(`no answer within ${timeoutMs} ms`);
      if (e instanceof SyntaxError) throw new JavaSummaryError('response is not JSON');
      throw new JavaSummaryError('could not reach the service');
    }
    const problem = checkSummary(body, input);
    if (problem) throw new JavaSummaryError(`bad response: ${problem}`);
    return body as GameSummary;
  }
}

// ---- checking what Java sent back -------------------------------------------------------------

const KILL_KEYS = ['shambler', 'sprinter', 'brute', 'mutant'];
const count = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const sameKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).length === keys.length && keys.every((k) => k in o);

function checkKills(v: unknown, where: string): string | null {
  if (!isObj(v) || !sameKeys(v, KILL_KEYS) || !KILL_KEYS.every((k) => count(v[k]))) return `${where} is not a kill count`;
  return null;
}

/**
 * Null when `v` has exactly the shape of a GameSummary for this input, otherwise what is wrong.
 * Only the shape and the survivor list are checked here; the numbers are trusted (shadow mode compares them).
 */
export function checkSummary(v: unknown, input: SummaryInput): string | null {
  if (!isObj(v)) return 'not an object';
  const top = ['outcome', 'rounds', 'survivors', 'kills', 'killTotal', 'survivorsLost', 'doorsOpened'];
  if (!sameKeys(v, top)) return 'wrong fields';
  if (!['won', 'lost', 'active'].includes(v.outcome as string)) return 'outcome';
  if (!count(v.rounds) || !count(v.killTotal) || !count(v.survivorsLost) || !count(v.doorsOpened)) return 'a total is not a count';
  const k = checkKills(v.kills, 'kills');
  if (k) return k;
  if (!Array.isArray(v.survivors) || v.survivors.length !== input.survivors.length) return 'wrong number of survivors';
  const svKeys = ['id', 'charId', 'owner', 'level', 'xp', 'alive', 'kills', 'killTotal', 'wounds', 'healed', 'doorsOpened', 'objectives'];
  for (let i = 0; i < v.survivors.length; i++) {
    const s = v.survivors[i] as unknown;
    const where = `survivors[${i}]`;
    if (!isObj(s) || !sameKeys(s, svKeys)) return `${where} has wrong fields`;
    if (s.id !== input.survivors[i]!.id) return `${where} is not survivor ${input.survivors[i]!.id}`;
    if (typeof s.charId !== 'string' || typeof s.owner !== 'string' || typeof s.alive !== 'boolean') return `${where} has a wrong type`;
    if (![s.level, s.xp, s.killTotal, s.wounds, s.healed, s.doorsOpened].every(count)) return `${where} has a total that is not a count`;
    const sk = checkKills(s.kills, `${where}.kills`);
    if (sk) return sk;
    if (!Array.isArray(s.objectives) || !s.objectives.every((o) => o === null || typeof o === 'string')) return `${where}.objectives`;
  }
  return null;
}

/** Paths where two JSON values differ, e.g. `survivors[1].healed`. At most 10, values left out of the log. */
export function differences(a: unknown, b: unknown, path = '', out: string[] = []): string[] {
  if (out.length >= 10) return out;
  if (isObj(a) && isObj(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) differences(a[key], b[key], path ? `${path}.${key}` : key, out);
  } else if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${path || 'value'}.length`);
    else a.forEach((x, i) => differences(x, b[i], `${path}[${i}]`, out));
  } else if (!Object.is(a, b)) {
    out.push(path || 'value');
  }
  return out;
}
