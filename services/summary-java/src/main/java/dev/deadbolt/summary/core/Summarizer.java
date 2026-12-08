package dev.deadbolt.summary.core;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

import dev.deadbolt.summary.core.GameSummary.Kills;
import dev.deadbolt.summary.core.GameSummary.SurvivorSummary;
import dev.deadbolt.summary.core.SummaryInput.SurvivorInput;

/**
 * The end-of-game summary: a line-by-line port of {@code summarize} in packages/engine/src/summary.ts.
 * Pure, like the TypeScript: no Spring, no I/O, the same input always gives the same output.
 * The parity test checks both give identical JSON for every file in fixtures/summary/.
 */
public final class Summarizer {

    /** Largest wound count one heal can credit (same as MAX_HEAL in TypeScript). */
    public static final int MAX_HEAL = 100;

    /** Known zombie types. The position in this list is the index into the kill counters. */
    private static final List<String> ZOMBIE_TYPES = List.of("shambler", "sprinter", "brute", "mutant");

    /** Only static methods here, so nobody needs to create a Summarizer. */
    private Summarizer() {}

    public static GameSummary summarize(SummaryInput input) {
        Objects.requireNonNull(input, "input");
        Objects.requireNonNull(input.survivors(), "survivors");
        Objects.requireNonNull(input.events(), "events");

        // Like `new Map()` in TypeScript: a LinkedHashMap keeps insertion order, so survivors come out in turn order.
        Map<String, Tally> by = new LinkedHashMap<>();
        for (SurvivorInput sv : input.survivors()) {
            by.put(sv.id(), new Tally(sv));
        }
        int[] teamKills = new int[ZOMBIE_TYPES.size()];
        int doorsOpened = 0;

        for (Map<String, Object> e : input.events()) {
            if (e == null) {
                throw new IllegalArgumentException("events must not contain null");
            }
            // `instanceof String t` checks the type and names the result in one go, like a TypeScript type guard.
            if (!(e.get("type") instanceof String type)) {
                continue;
            }
            switch (type) {
                case "zombie_killed" -> {
                    // List.of(...) refuses to even look up null, so check for text first.
                    int z = e.get("zombieType") instanceof String zt ? ZOMBIE_TYPES.indexOf(zt) : -1;
                    if (z >= 0) {
                        teamKills[z]++;
                        Tally killer = who(by, e, "by");
                        if (killer != null) killer.kills[z]++;
                    }
                }
                case "wounded" -> {
                    Tally s = who(by, e, "survivor");
                    if (s != null) s.wounds++;
                }
                case "healed" -> {
                    Tally s = who(by, e, "medic");
                    if (s != null) s.healed += healAmount(e.get("wounds"));
                }
                case "door_opened" -> {
                    Tally s = who(by, e, "survivor");
                    if (s != null) s.doorsOpened++;
                    doorsOpened++;
                }
                case "objective_taken" -> {
                    Tally s = who(by, e, "survivor");
                    if (s != null) s.objectives.add(e.get("kind") instanceof String kind ? kind : null);
                }
                default -> {
                    // Every other event type does not affect the summary.
                }
            }
        }

        List<SurvivorSummary> survivors = by.values().stream().map(Tally::toSummary).toList();
        int survivorsLost = (int) survivors.stream().filter(s -> !s.alive()).count();
        return new GameSummary(
                input.status(), input.round(), survivors, kills(teamKills), sum(teamKills), survivorsLost, doorsOpened);
    }

    /** The survivor named by field {@code key} of the event, or null if it is not a listed survivor's id. */
    private static Tally who(Map<String, Tally> by, Map<String, Object> e, String key) {
        return e.get(key) instanceof String id ? by.get(id) : null;
    }

    /** Wounds credited for one heal: a whole number from 1 to MAX_HEAL, anything else counts as 1. */
    private static int healAmount(Object wounds) {
        if (wounds instanceof Number n) {
            double d = n.doubleValue();
            if (d >= 1 && d <= MAX_HEAL && d == Math.floor(d)) return (int) d;
        }
        return 1;
    }

    private static Kills kills(int[] k) {
        return new Kills(k[0], k[1], k[2], k[3]);
    }

    private static int sum(int[] k) {
        int n = 0;
        for (int v : k) n += v;
        return n;
    }

    /**
     * Running totals for one survivor while the log is read. Records cannot change once made, so the
     * counting happens in this small mutable class and becomes a record at the end.
     */
    private static final class Tally {
        final SurvivorInput sv;
        final int[] kills = new int[ZOMBIE_TYPES.size()];
        int wounds;
        int healed;
        int doorsOpened;
        final List<String> objectives = new ArrayList<>();

        Tally(SurvivorInput sv) {
            this.sv = sv;
        }

        SurvivorSummary toSummary() {
            return new SurvivorSummary(
                    sv.id(), sv.charId(), sv.owner(), sv.level(), sv.xp(), sv.alive(),
                    kills(kills), sum(kills), wounds, healed, doorsOpened,
                    Collections.unmodifiableList(objectives));
        }
    }
}
