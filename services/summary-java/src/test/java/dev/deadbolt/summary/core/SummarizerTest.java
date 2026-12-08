package dev.deadbolt.summary.core;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.math.BigInteger;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;

import dev.deadbolt.summary.core.GameSummary.Kills;
import dev.deadbolt.summary.core.GameSummary.SurvivorSummary;
import dev.deadbolt.summary.core.SummaryInput.SurvivorInput;

/**
 * Unit tests for {@link Summarizer}. Each test name says the behaviour it protects, and the comment above it is
 * the one-sentence requirement. The parity test covers the same ground with whole fixture files; these are small
 * and pinpoint which rule broke.
 */
class SummarizerTest {

    // ---- helpers ---------------------------------------------------------------------------------

    private static SurvivorInput survivor(String id) {
        return new SurvivorInput(id, "dana", "p0", 0, 0, true);
    }

    /** An event from key/value pairs: event("type", "wounded", "survivor", "s1"). Values may be null. */
    private static Map<String, Object> event(Object... keyValues) {
        Map<String, Object> e = new HashMap<>();
        for (int i = 0; i < keyValues.length; i += 2) e.put((String) keyValues[i], keyValues[i + 1]);
        return e;
    }

    private static Map<String, Object> kill(Object zombieType, Object by) {
        return event("type", "zombie_killed", "zombieType", zombieType, "by", by);
    }

    /** Summarizes a two-survivor game (s1, s2) with the given events. */
    @SafeVarargs
    private static GameSummary summarize(Map<String, Object>... events) {
        return Summarizer.summarize(new SummaryInput(
                "active", 3, List.of(survivor("s1"), survivor("s2")), Arrays.asList(events)));
    }

    private static SurvivorSummary s(GameSummary sum, String id) {
        return sum.survivors().stream().filter(x -> x.id().equals(id)).findFirst().orElseThrow();
    }

    // ---- kills -----------------------------------------------------------------------------------

    // Requirement: a kill is credited to the survivor named in "by", by zombie type, and also counts for the team.
    @Test
    void killIsCreditedToTheSurvivorWhoMadeIt() {
        GameSummary sum = summarize(kill("shambler", "s1"), kill("brute", "s1"), kill("mutant", "s2"));

        assertThat(s(sum, "s1").kills()).isEqualTo(new Kills(1, 0, 1, 0));
        assertThat(s(sum, "s1").killTotal()).isEqualTo(2);
        assertThat(s(sum, "s2").killTotal()).isEqualTo(1);
        assertThat(sum.kills()).isEqualTo(new Kills(1, 0, 1, 1));
        assertThat(sum.killTotal()).isEqualTo(3);
    }

    // Requirement: a kill that no listed survivor can be credited with still counts for the team.
    @Test
    void killWithNoListedKillerCountsForTeamOnly() {
        GameSummary sum = summarize(kill("sprinter", null), kill("sprinter", "nobody"), kill("sprinter", 42),
                event("type", "zombie_killed", "zombieType", "sprinter"));

        assertThat(sum.kills().sprinter()).isEqualTo(4);
        assertThat(sum.killTotal()).isEqualTo(4);
        assertThat(sum.survivors()).allSatisfy(x -> assertThat(x.killTotal()).isZero());
    }

    // Requirement: a kill of an unknown or missing zombie type is ignored completely, team total included.
    @Test
    void killOfUnknownZombieTypeIsIgnoredEverywhere() {
        GameSummary sum = summarize(kill("ghoul", "s1"), kill(null, "s1"), kill(3, "s1"), kill("Shambler", "s1"));

        assertThat(sum.killTotal()).isZero();
        assertThat(sum.kills()).isEqualTo(new Kills(0, 0, 0, 0));
        assertThat(s(sum, "s1").killTotal()).isZero();
    }

    // ---- wounds and healing ----------------------------------------------------------------------

    // Requirement: every wound a survivor takes counts, even ones healed later.
    @Test
    void everyWoundCountsEvenAfterHealing() {
        GameSummary sum = summarize(
                event("type", "wounded", "survivor", "s2"),
                event("type", "healed", "medic", "s1", "target", "s2", "wounds", 1),
                event("type", "wounded", "survivor", "s2"));

        assertThat(s(sum, "s2").wounds()).isEqualTo(2);
        assertThat(s(sum, "s1").wounds()).isZero();
    }

    static Stream<Arguments> wholeWoundCounts() {
        return Stream.of(Arguments.of(1, 1), Arguments.of(2, 2), Arguments.of(100, 100), Arguments.of(2.0, 2));
    }

    // Requirement: a heal credits the medic with its wound count when that is a whole number from 1 to 100.
    @ParameterizedTest(name = "wounds {0} credits {1}")
    @MethodSource("wholeWoundCounts")
    void healCreditsMedicWithWholeWoundCount(Object wounds, int expected) {
        GameSummary sum = summarize(event("type", "healed", "medic", "s1", "target", "s2", "wounds", wounds));

        assertThat(s(sum, "s1").healed()).isEqualTo(expected);
        assertThat(s(sum, "s2").healed()).isZero();
    }

    static Stream<Object> oddWoundCounts() {
        // 2.5 matters: rounding it down would give 2, not 1. With only 1.5, dropping the whole-number check went unnoticed
        // (PIT found that), because 1.5 rounds down to 1, the same as the fallback.
        return Stream.of(null, 0, -1, 1.5, 2.5, 101, "2", "abc", true, List.of(3), new BigInteger("99999999999999999999"));
    }

    // Requirement: a heal whose wound count is missing or not a whole number from 1 to 100 counts as 1.
    @ParameterizedTest(name = "wounds {0} counts as 1")
    @MethodSource("oddWoundCounts")
    void healWithOddWoundCountCountsAsOne(Object wounds) {
        GameSummary sum = summarize(event("type", "healed", "medic", "s1", "wounds", wounds));

        assertThat(s(sum, "s1").healed()).isEqualTo(1);
    }

    // Requirement: a heal with no wound count at all counts as 1.
    @Test
    void healWithoutWoundCountCountsAsOne() {
        assertThat(s(summarize(event("type", "healed", "medic", "s1")), "s1").healed()).isEqualTo(1);
    }

    // ---- doors and objectives --------------------------------------------------------------------

    // Requirement: a door opened by someone who is not a listed survivor still counts for the team.
    @Test
    void doorOpenedByUnknownSurvivorStillCountsForTeam() {
        GameSummary sum = summarize(
                event("type", "door_opened", "survivor", "s1"),
                event("type", "door_opened", "survivor", "ghost"),
                event("type", "door_opened"));

        assertThat(sum.doorsOpened()).isEqualTo(3);
        assertThat(s(sum, "s1").doorsOpened()).isEqualTo(1);
        assertThat(s(sum, "s2").doorsOpened()).isZero();
    }

    // Requirement: each survivor's objectives are listed in the order they were taken.
    @Test
    void objectivesAreListedInTheOrderTaken() {
        GameSummary sum = summarize(
                event("type", "objective_taken", "survivor", "s1", "kind", "keys"),
                event("type", "objective_taken", "survivor", "s2", "kind", "supplies"),
                event("type", "objective_taken", "survivor", "s1", "kind", "fuel"));

        assertThat(s(sum, "s1").objectives()).containsExactly("keys", "fuel");
        assertThat(s(sum, "s2").objectives()).containsExactly("supplies");
    }

    // Requirement: an objective whose kind is missing or not text is still listed, as null.
    @Test
    void objectiveWithoutTextKindIsRecordedAsNull() {
        GameSummary sum = summarize(
                event("type", "objective_taken", "survivor", "s1"),
                event("type", "objective_taken", "survivor", "s1", "kind", 5));

        assertThat(s(sum, "s1").objectives()).containsExactly(null, null);
    }

    // ---- the log as a whole ----------------------------------------------------------------------

    // Requirement: events the summary does not know about, or with no text type, change nothing.
    @Test
    void unknownOrMissingEventTypesChangeNothing() {
        GameSummary sum = summarize(
                event("type", "attack", "survivor", "s1"),
                event("type", "ZOMBIE_KILLED", "zombieType", "shambler", "by", "s1"),
                event("type", 7),
                event("survivor", "s1"));

        assertThat(sum).isEqualTo(summarize());
    }

    // Requirement: with no events, every count is zero and each survivor's level, xp and alive are copied from the input.
    @Test
    void emptyLogGivesZeroCountsAndCopiesSurvivorFields() {
        SummaryInput input = new SummaryInput("active", 1,
                List.of(new SurvivorInput("s1", "ray", "p1", 2, 21, false)), List.of());

        GameSummary sum = Summarizer.summarize(input);

        assertThat(sum.survivors()).containsExactly(new SurvivorSummary(
                "s1", "ray", "p1", 2, 21, false, new Kills(0, 0, 0, 0), 0, 0, 0, 0, List.of()));
        assertThat(sum.killTotal()).isZero();
        assertThat(sum.doorsOpened()).isZero();
    }

    // Requirement: the outcome and round count are copied from the input unchanged.
    @Test
    void outcomeAndRoundsAreCopiedFromInput() {
        GameSummary sum = Summarizer.summarize(new SummaryInput("won", 14, List.of(), List.of()));

        assertThat(sum.outcome()).isEqualTo("won");
        assertThat(sum.rounds()).isEqualTo(14);
    }

    // Requirement: survivorsLost counts the survivors who are not alive.
    @Test
    void survivorsLostCountsSurvivorsWhoAreNotAlive() {
        SummaryInput input = new SummaryInput("lost", 7, List.of(
                new SurvivorInput("s1", "dana", "p0", 0, 0, false),
                new SurvivorInput("s2", "ray", "p0", 0, 0, true),
                new SurvivorInput("s3", "lena", "p0", 0, 0, false)), List.of());

        assertThat(Summarizer.summarize(input).survivorsLost()).isEqualTo(2);
    }

    // Requirement: survivors come out in the order they went in (turn order), not sorted.
    @Test
    void survivorsComeOutInInputOrder() {
        // This order is neither sorted nor the order a HashMap happens to give for these ids (s3, s4, s5, s6, s1, s2).
        // The first version used s3, s1, s2, which is exactly HashMap order, so swapping in a HashMap went unnoticed.
        List<String> ids = List.of("s5", "s2", "s6", "s1", "s4", "s3");
        SummaryInput input = new SummaryInput("active", 1, ids.stream().map(SummarizerTest::survivor).toList(), List.of());

        assertThat(Summarizer.summarize(input).survivors()).extracting(SurvivorSummary::id).containsExactlyElementsOf(ids);
    }

    // Requirement: missing survivors or events, or a null event, are refused instead of giving a wrong summary.
    @Test
    void missingListsOrNullEventsAreRejected() {
        List<Map<String, Object>> withNull = new ArrayList<>();
        withNull.add(null);

        assertThatThrownBy(() -> Summarizer.summarize(new SummaryInput("won", 1, null, List.of())))
                .isInstanceOf(NullPointerException.class);
        assertThatThrownBy(() -> Summarizer.summarize(new SummaryInput("won", 1, List.of(), null)))
                .isInstanceOf(NullPointerException.class);
        assertThatThrownBy(() -> Summarizer.summarize(new SummaryInput("won", 1, List.of(), withNull)))
                .isInstanceOf(IllegalArgumentException.class);
    }
}
