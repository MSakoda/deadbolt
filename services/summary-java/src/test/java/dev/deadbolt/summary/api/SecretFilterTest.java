package dev.deadbolt.summary.api;

import static org.assertj.core.api.Assertions.assertThatCode;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.NullAndEmptySource;
import org.junit.jupiter.params.provider.ValueSource;
import org.junit.jupiter.api.Test;

import dev.deadbolt.summary.SummaryProperties;

/** Plain unit tests: the filter is created by hand, no Spring needed. */
class SecretFilterTest {

    // Requirement: the service refuses to start when SUMMARY_SECRET is missing or shorter than 16 characters.
    @ParameterizedTest(name = "secret \"{0}\"")
    @NullAndEmptySource
    @ValueSource(strings = {"short", "fifteen-chars!!"})
    void missingOrShortSecretStopsStartup(String secret) {
        assertThatThrownBy(() -> new SecretFilter(new SummaryProperties(secret, 1024)))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("SUMMARY_SECRET");
    }

    // Requirement: a secret of 16 characters or more is accepted.
    @Test
    void secretOfSixteenCharactersIsAccepted() {
        assertThatCode(() -> new SecretFilter(new SummaryProperties("sixteen-chars!!!", 1024))).doesNotThrowAnyException();
    }
}
