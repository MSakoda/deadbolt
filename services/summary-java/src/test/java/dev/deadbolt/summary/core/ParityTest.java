package dev.deadbolt.summary.core;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.stream.Stream;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.json.JsonMapper;

/**
 * Requirement: for every file in fixtures/summary/, Java gives exactly the JSON that TypeScript gave.
 *
 * <p>The TypeScript twin is packages/engine/test/summary-parity.test.ts. Both read the same files, so
 * both passing means the two implementations agree on every case there.
 */
class ParityTest {

    /** Maven runs tests from services/summary-java, so the fixtures are two folders up. */
    private static final Path DIR = Path.of("../../fixtures/summary");
    private static final ObjectMapper JSON = JsonMapper.builder().build();

    static Stream<String> fixtureFiles() throws IOException {
        try (Stream<Path> files = Files.list(DIR)) {
            return files.map(p -> p.getFileName().toString()).filter(n -> n.endsWith(".json")).sorted().toList().stream();
        }
    }

    // Requirement: the parity check really has fixtures to compare (a wrong folder must not pass silently).
    @Test
    void fixturesArePresent() throws IOException {
        assertThat(fixtureFiles().count()).isGreaterThanOrEqualTo(10);
    }

    @ParameterizedTest(name = "{0}")
    @MethodSource("fixtureFiles")
    void javaSummaryMatchesTypeScript(String file) throws IOException {
        JsonNode fixture = JSON.readTree(Files.readString(DIR.resolve(file)));
        SummaryInput input = JSON.treeToValue(fixture.get("input"), SummaryInput.class);

        // Compare as JSON trees, the form that crosses the wire, so key order does not matter but every value does.
        JsonNode actual = JSON.valueToTree(Summarizer.summarize(input));

        assertThat(actual)
                .as("%s: %s", file, fixture.get("requirement").asString())
                .isEqualTo(fixture.get("expected"));
    }
}
