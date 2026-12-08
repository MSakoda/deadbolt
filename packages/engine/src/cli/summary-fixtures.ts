/**
 * Writes fixtures/summary/*.json: the shared test cases for the game summary.
 * Each file is { name, requirement, input, expected }, where `expected` is what the TypeScript
 * `summarize` gives for `input`. The engine's Vitest suite and the Java service's JUnit suite both
 * read these files, so passing both means the two implementations agree (parity).
 *
 * Run: npm run fixtures:summary -w @deadbolt/engine
 */
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGame } from '../setup';
import { applyAction } from '../apply';
import { chooseAction } from '../bot';
import { CHARACTERS } from '../data/characters';
import { summarize, summaryInput, type SummaryInput } from '../summary';
import type { GameEvent, GameState } from '../types';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '../../../../fixtures/summary');

interface Fixture { name: string; requirement: string; input: SummaryInput }

// ---- Real games, played by the bot from fixed seeds -------------------------------------------

/** Plays one bot game and returns its final state plus every event, creation included. */
function botGame(seed: number, survivorCount: number, players: number): { state: GameState; events: GameEvent[] } {
  const survivors = CHARACTERS.slice(0, survivorCount).map((c, i) => ({ charId: c.id, owner: `p${i % players}` }));
  const created = createGame({ seed, survivors });
  let state = created.state;
  const events: GameEvent[] = [...created.events];
  for (let n = 0; state.status === 'active' && state.round <= 40 && n < 20000; n++) {
    const r = applyAction(state, chooseAction(state));
    if (!r.ok) throw new Error(`bot made an illegal move in seed ${seed}: ${r.error}`);
    state = r.state;
    events.push(...r.events);
  }
  return { state, events };
}

/** The first seed (from 1 up) whose game ends with `outcome`, so the choice is deterministic. */
function firstGame(outcome: 'won' | 'lost', survivorCount: number, players: number): Fixture {
  for (let seed = 1; seed < 500; seed++) {
    const { state, events } = botGame(seed, survivorCount, players);
    if (state.status !== outcome) continue;
    return {
      name: `bot-${survivorCount}-survivors-${outcome}-seed-${seed}`,
      requirement: `A real ${survivorCount}-survivor game that was ${outcome} is summarized the same way in both languages.`,
      input: summaryInput(state, events),
    };
  }
  throw new Error(`no ${outcome} game found for ${survivorCount} survivors`);
}

// ---- Hand-written edge cases ------------------------------------------------------------------

const sv = (id: string, extra: Partial<SummaryInput['survivors'][number]> = {}): SummaryInput['survivors'][number] =>
  ({ id, charId: 'dana', owner: 'p0', level: 0, xp: 0, alive: true, ...extra });
const two = [sv('s1', { charId: 'dana', owner: 'p0' }), sv('s2', { charId: 'ray', owner: 'p1' })];
const kill = (zombieType: unknown, by: unknown): GameEvent => ({ type: 'zombie_killed', id: 'z', zombieType, zone: 'shop', by, how: 'melee', xp: 1 });

const edgeCases: Fixture[] = [
  {
    name: 'empty-log',
    requirement: 'With no events, every count is zero and each survivor still appears with level, xp and alive copied from the input.',
    input: { status: 'active', round: 1, survivors: [sv('s1', { level: 2, xp: 20 }), sv('s2', { alive: false })], events: [] },
  },
  {
    name: 'no-survivors',
    requirement: 'With no survivors listed, team kills and doors are still counted.',
    input: { status: 'lost', round: 3, survivors: [], events: [kill('shambler', 's1'), { type: 'door_opened', survivor: 's1' }] },
  },
  {
    name: 'unknown-event-types',
    requirement: 'Events the summary does not know about change nothing.',
    input: {
      status: 'active', round: 2, survivors: two,
      events: [{ type: 'attack', survivor: 's1' }, { type: 'teleported', survivor: 's1' }, { type: '' }, { type: 'ZOMBIE_KILLED', zombieType: 'shambler', by: 's1' }],
    },
  },
  {
    name: 'kill-without-killer',
    requirement: 'A kill that no listed survivor can be credited with still counts for the team.',
    input: {
      status: 'active', round: 2, survivors: two,
      events: [kill('sprinter', null), kill('sprinter', undefined), kill('brute', 'nobody'), kill('shambler', 42), kill('mutant', 's2')],
    },
  },
  {
    name: 'unknown-zombie-type',
    requirement: 'A kill of an unknown or missing zombie type is ignored completely, team total included.',
    input: { status: 'active', round: 2, survivors: two, events: [kill('ghoul', 's1'), kill(undefined, 's1'), kill(3, 's1'), kill('Shambler', 's1'), kill('shambler', 's1')] },
  },
  {
    name: 'heal-wound-counts',
    requirement: 'A heal credits the medic with its wound count when that is a whole number from 1 to 100, and with 1 otherwise.',
    input: {
      status: 'active', round: 2, survivors: two,
      events: [
        // Used as given: s1 gets 2 + 1 + 100 = 103.
        { type: 'healed', medic: 's1', target: 's2', wounds: 2 },
        { type: 'healed', medic: 's1', target: 's2', wounds: 1 },
        { type: 'healed', medic: 's1', target: 's2', wounds: 100 },
        // Each counts as 1: s2 gets 11.
        { type: 'healed', medic: 's2', target: 's1' },
        { type: 'healed', medic: 's2', target: 's1', wounds: 0 },
        { type: 'healed', medic: 's2', target: 's1', wounds: -1 },
        { type: 'healed', medic: 's2', target: 's1', wounds: 1.5 },
        { type: 'healed', medic: 's2', target: 's1', wounds: 2.5 },
        { type: 'healed', medic: 's2', target: 's1', wounds: 101 },
        { type: 'healed', medic: 's2', target: 's1', wounds: null },
        { type: 'healed', medic: 's2', target: 's1', wounds: '2' },
        { type: 'healed', medic: 's2', target: 's1', wounds: 'abc' },
        { type: 'healed', medic: 's2', target: 's1', wounds: true },
        { type: 'healed', medic: 's2', target: 's1', wounds: [3] },
      ],
    },
  },
  {
    name: 'events-for-unknown-survivors',
    requirement: 'Wounds, heals and objectives for a survivor not in the list are dropped, but a door they open still counts for the team.',
    input: {
      status: 'active', round: 2, survivors: two,
      events: [
        { type: 'wounded', survivor: 'ghost', wounds: 1 },
        { type: 'wounded' },
        { type: 'healed', medic: 'ghost', wounds: 1 },
        { type: 'objective_taken', survivor: 'ghost', kind: 'keys' },
        { type: 'door_opened', survivor: 'ghost' },
        { type: 'door_opened' },
      ],
    },
  },
  {
    name: 'objective-kinds',
    requirement: 'Objectives are listed per survivor in the order taken; a text kind is copied as given, anything else becomes null.',
    input: {
      status: 'won', round: 9, survivors: two,
      events: [
        { type: 'objective_taken', survivor: 's1', kind: 'keys' },
        { type: 'objective_taken', survivor: 's1', kind: 'fuel' },
        { type: 'objective_taken', survivor: 's1', kind: 'supplies' },
        { type: 'objective_taken', survivor: 's2', kind: 'gold' },
        { type: 'objective_taken', survivor: 's2' },
        { type: 'objective_taken', survivor: 's2', kind: 5 },
        { type: 'objective_taken', survivor: 's2', kind: { name: 'keys' } },
      ],
    },
  },
  {
    name: 'repeated-wounds-and-losses',
    requirement: 'Every wound counts, even after healing, and survivorsLost counts survivors who are not alive.',
    input: {
      status: 'lost', round: 7,
      survivors: [sv('s1', { alive: false, level: 1, xp: 9 }), sv('s2', { alive: false }), sv('s3', { charId: 'lena', owner: 'p2' })],
      events: [
        { type: 'wounded', survivor: 's1', source: 'shambler', wounds: 1 },
        { type: 'healed', medic: 's3', target: 's1', wounds: 1 },
        { type: 'wounded', survivor: 's1', source: 'brute', wounds: 1 },
        { type: 'wounded', survivor: 's1', source: 'brute', wounds: 2 },
        { type: 'wounded', survivor: 's2', source: 'sprinter', wounds: 1 },
      ],
    },
  },
  {
    name: 'one-owner-many-survivors',
    requirement: 'Survivors are kept apart even when one player owns them all, and appear in input order.',
    input: {
      status: 'won', round: 12,
      // Not sorted, and not the order Java's HashMap gives for these ids (s3, s1, s2), so a lost order shows.
      survivors: [sv('s2', { charId: 'ray' }), sv('s3', { charId: 'lena' }), sv('s1', { charId: 'dana' })],
      events: [kill('shambler', 's1'), kill('brute', 's2'), kill('brute', 's2'), kill('sprinter', 's3'), { type: 'door_opened', survivor: 's2' }],
    },
  },
];

// ---- Write ------------------------------------------------------------------------------------

/** Pretty JSON, but one event per line so real game logs stay readable and diff well. */
function format(f: Fixture): string {
  const doc = { ...f, input: { ...f.input, events: '__EVENTS__' }, expected: summarize(f.input) };
  const events = f.input.events.length
    ? `[\n      ${f.input.events.map((e) => JSON.stringify(e)).join(',\n      ')}\n    ]`
    : '[]';
  return JSON.stringify(doc, null, 2).replace('"__EVENTS__"', events) + '\n';
}

const fixtures: Fixture[] = [
  ...edgeCases,
  firstGame('won', 1, 1),
  firstGame('lost', 3, 3),
  firstGame('won', 4, 2),
  firstGame('lost', 6, 3),
];

mkdirSync(OUT, { recursive: true });
for (const f of readdirSync(OUT)) if (f.endsWith('.json')) rmSync(join(OUT, f));
for (const f of fixtures) writeFileSync(join(OUT, `${f.name}.json`), format(f));
console.log(`wrote ${fixtures.length} fixtures to ${OUT}`);
