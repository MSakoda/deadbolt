package dev.deadbolt.summary.core;

import java.util.List;

/**
 * The result. Field names match the TypeScript {@code GameSummary} exactly, because Jackson turns
 * record components into JSON keys with the same names.
 */
public record GameSummary(
        String outcome,
        int rounds,
        List<SurvivorSummary> survivors,
        Kills kills,
        int killTotal,
        int survivorsLost,
        int doorsOpened) {

    /** One survivor's totals. {@code objectives} may hold null for an event with no text kind. */
    public record SurvivorSummary(
            String id,
            String charId,
            String owner,
            int level,
            int xp,
            boolean alive,
            Kills kills,
            int killTotal,
            int wounds,
            int healed,
            int doorsOpened,
            List<String> objectives) {}

    /** Kills by zombie type. In TypeScript: {@code Record<ZombieType, number>}. */
    public record Kills(int shambler, int sprinter, int brute, int mutant) {}
}
