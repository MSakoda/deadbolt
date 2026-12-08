import type { GameEvent, GameState, ObjectiveKind, SurvivorId, ZombieType } from './types';

const ZOMBIE_TYPES: ZombieType[] = ['shambler', 'sprinter', 'brute', 'mutant'];
const emptyKills = (): Record<ZombieType, number> => ({ shambler: 0, sprinter: 0, brute: 0, mutant: 0 });

/** Largest wound count one heal can credit; keeps totals far from overflowing in the Java service. */
export const MAX_HEAL = 100;
/** Wounds credited for one heal: a whole number from 1 to MAX_HEAL, anything else counts as 1. */
const healAmount = (w: unknown): number => (Number.isInteger(w) && (w as number) >= 1 && (w as number) <= MAX_HEAL ? (w as number) : 1);

export interface SurvivorSummary {
  id: SurvivorId;
  charId: string;
  owner: string;
  level: number;
  xp: number;
  alive: boolean;
  kills: Record<ZombieType, number>;
  killTotal: number;
  /** Wounds taken over the whole game (healed ones included). */
  wounds: number;
  /** Wounds this survivor healed on others as the medic. */
  healed: number;
  doorsOpened: number;
  /** Objectives this survivor picked up, in order (null when an event had no kind). */
  objectives: (ObjectiveKind | null)[];
}

export interface GameSummary {
  outcome: 'won' | 'lost' | 'active';
  rounds: number;
  survivors: SurvivorSummary[];
  /** Everything killed, including zombies nobody gets credit for (fire, friendly accidents). */
  kills: Record<ZombieType, number>;
  killTotal: number;
  survivorsLost: number;
  doorsOpened: number;
}

/**
 * Everything a summary needs, and nothing more: the slice of the final state plus the event log.
 * This is also the body the server sends to the Java summary service, and the `input` of every
 * file in fixtures/summary/.
 */
export interface SummaryInput {
  status: GameState['status'];
  round: number;
  /** In turn order. */
  survivors: { id: SurvivorId; charId: string; owner: string; level: number; xp: number; alive: boolean }[];
  events: GameEvent[];
}

/** Cuts a game down to the summary input. */
export function summaryInput(state: GameState, events: GameEvent[]): SummaryInput {
  return {
    status: state.status,
    round: state.round,
    survivors: state.turnOrder.map((id) => {
      const sv = state.survivors[id]!;
      return { id, charId: sv.charId, owner: sv.owner, level: sv.level, xp: sv.xp, alive: sv.alive };
    }),
    events,
  };
}

/**
 * Totals for a game, read from its final state and the events of every step. Pure: the same inputs
 * always give the same summary, so hot-seat, the server and emails can all use it.
 */
export function summarizeGame(state: GameState, events: GameEvent[]): GameSummary {
  return summarize(summaryInput(state, events));
}

/** The summary itself. The Java service must give exactly this for the same input. */
export function summarize(input: SummaryInput): GameSummary {
  const { events } = input;
  const by = new Map<SurvivorId, SurvivorSummary>();
  for (const sv of input.survivors) {
    by.set(sv.id, {
      id: sv.id, charId: sv.charId, owner: sv.owner, level: sv.level, xp: sv.xp, alive: sv.alive,
      kills: emptyKills(), killTotal: 0, wounds: 0, healed: 0, doorsOpened: 0, objectives: [],
    });
  }
  const kills = emptyKills();
  let doorsOpened = 0;
  for (const e of events) {
    const who = (key: string): SurvivorSummary | undefined => {
      const v = e[key];
      return typeof v === 'string' ? by.get(v) : undefined;
    };
    switch (e.type) {
      case 'zombie_killed': {
        const t = e['zombieType'] as ZombieType;
        if (!ZOMBIE_TYPES.includes(t)) break;
        kills[t] += 1;
        const k = who('by');
        if (k) { k.kills[t] += 1; k.killTotal += 1; }
        break;
      }
      case 'wounded': { const s = who('survivor'); if (s) s.wounds += 1; break; }
      case 'healed': { const s = who('medic'); if (s) s.healed += healAmount(e['wounds']); break; }
      case 'door_opened': { const s = who('survivor'); if (s) s.doorsOpened += 1; doorsOpened += 1; break; }
      case 'objective_taken': {
        const s = who('survivor');
        const kind = e['kind'];
        if (s) s.objectives.push(typeof kind === 'string' ? (kind as ObjectiveKind) : null);
        break;
      }
    }
  }
  const list = [...by.values()];
  return {
    outcome: input.status,
    rounds: input.round,
    survivors: list,
    kills,
    killTotal: ZOMBIE_TYPES.reduce((n, t) => n + kills[t], 0),
    survivorsLost: list.filter((s) => !s.alive).length,
    doorsOpened,
  };
}
