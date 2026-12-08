package dev.deadbolt.summary.core;

import java.util.List;
import java.util.Map;

/**
 * What a summary is computed from. Same fields as the TypeScript {@code SummaryInput}.
 *
 * <p>A record is a small immutable data class: Java writes the constructor, the getters
 * ({@code input.round()}), equals, hashCode and toString for you. Closest TypeScript match:
 * a {@code readonly} interface plus a function that builds it.
 *
 * @param status    "active", "won" or "lost"; copied into the summary as {@code outcome}
 * @param round     the round the game ended in
 * @param survivors in turn order
 * @param events    the whole event log. Each event is a loose bag of fields, like
 *                  {@code Record<string, unknown>} in TypeScript: only "type" is always there.
 */
public record SummaryInput(String status, int round, List<SurvivorInput> survivors, List<Map<String, Object>> events) {

    /** One survivor as it stood at the end of the game. */
    public record SurvivorInput(String id, String charId, String owner, int level, int xp, boolean alive) {}
}
