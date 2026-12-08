package dev.deadbolt.summary.api;

import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

import dev.deadbolt.summary.core.SummaryInput;
import dev.deadbolt.summary.core.SummaryInput.SurvivorInput;
import jakarta.validation.Valid;
import jakarta.validation.constraints.AssertTrue;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Pattern;
import jakarta.validation.constraints.Size;

/**
 * The JSON body of POST /v1/summaries, with its validation rules. Same fields as {@link SummaryInput}, but this
 * is the outside world's shape: anything can arrive here, so every field is checked before the core sees it.
 * Think of it as a zod schema written as annotations.
 *
 * <p>Numbers and booleans are wrapper types ({@code Integer}, {@code Boolean}), not {@code int}/{@code boolean}:
 * a missing {@code int} silently becomes 0, while a missing {@code Integer} is null and fails {@code @NotNull}.
 */
public record SummaryRequest(
        @NotNull @Pattern(regexp = "active|won|lost", message = "must be active, won or lost") String status,
        @NotNull @Min(0) @Max(10_000) Integer round,
        @NotNull @Size(max = 6) List<@NotNull @Valid SurvivorRequest> survivors,
        // Events stay loose (any fields), like the TypeScript Record<string, unknown>; only null entries are refused.
        @NotNull List<@NotNull Map<String, Object>> events) {

    public record SurvivorRequest(
            @NotBlank @Size(max = 64) String id,
            @NotBlank @Size(max = 64) String charId,
            @NotBlank @Size(max = 128) String owner,
            @NotNull @Min(0) @Max(10) Integer level,
            @NotNull @Min(0) @Max(1_000_000) Integer xp,
            @NotNull Boolean alive) {}

    /** Two survivors with one id would be merged into one line of the summary, so refuse that instead. */
    @AssertTrue(message = "survivor ids must be unique")
    public boolean isSurvivorIdsUnique() {
        if (survivors == null) return true;
        Set<String> seen = new HashSet<>();
        return survivors.stream().filter(Objects::nonNull).allMatch(s -> seen.add(s.id()));
    }

    /** The core's input. Call only after validation passed, so nothing here is null. */
    public SummaryInput toInput() {
        List<SurvivorInput> list = survivors.stream()
                .map(s -> new SurvivorInput(s.id(), s.charId(), s.owner(), s.level(), s.xp(), s.alive()))
                .toList();
        return new SummaryInput(status, round, list, events);
    }
}
