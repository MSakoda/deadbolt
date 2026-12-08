package dev.deadbolt.summary.api;

import static org.assertj.core.api.Assertions.assertThat;
import static org.hamcrest.Matchers.hasItem;
import static org.hamcrest.Matchers.not;
import static org.hamcrest.Matchers.containsString;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.stream.Stream;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.http.MediaType;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * HTTP tests for POST /v1/summaries: the secret, the size limit, validation and error shapes.
 * {@code @WebMvcTest} starts the web layer (controllers, filters, error handler) without a real port.
 */
@WebMvcTest
@TestPropertySource(properties = "summary.secret=" + SummaryControllerTest.SECRET)
class SummaryControllerTest {

    static final String SECRET = "test-secret-0123456789";
    private static final ObjectMapper JSON = JsonMapper.builder().build();

    /** A small valid body. Bad-input tests change one thing in it. Triple quotes make a text block (multi-line string). */
    private static final String VALID = """
            {"status":"won","round":5,
             "survivors":[{"id":"s1","charId":"dana","owner":"p0","level":1,"xp":9,"alive":true}],
             "events":[{"type":"zombie_killed","zombieType":"brute","by":"s1"}]}
            """;

    @Autowired
    private MockMvc mvc;

    private static MockHttpServletRequestBuilder summaryRequest(String body) {
        return post("/v1/summaries").header(SecretFilter.HEADER, SECRET).contentType(MediaType.APPLICATION_JSON).content(body);
    }

    private ResultActions send(String body) throws Exception {
        return mvc.perform(summaryRequest(body));
    }

    // ---- the happy path --------------------------------------------------------------------------

    // Requirement: a valid request with the right secret gets 200 and the summary as JSON.
    @Test
    void validRequestGetsTheSummary() throws Exception {
        send(VALID)
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_JSON))
                .andExpect(jsonPath("$.outcome").value("won"))
                .andExpect(jsonPath("$.killTotal").value(1))
                .andExpect(jsonPath("$.survivors[0].kills.brute").value(1));
    }

    static Stream<String> fixtureFiles() throws IOException {
        try (Stream<Path> files = Files.list(Path.of("../../fixtures/summary"))) {
            return files.map(p -> p.getFileName().toString()).filter(n -> n.endsWith(".json")).sorted().toList().stream();
        }
    }

    // Requirement: over HTTP, every fixture's input gives exactly the TypeScript summary (parity through Spring's JSON).
    @ParameterizedTest(name = "{0}")
    @MethodSource("fixtureFiles")
    void everyFixtureGivesTheTypeScriptSummaryOverHttp(String file) throws Exception {
        JsonNode fixture = JSON.readTree(Files.readString(Path.of("../../fixtures/summary", file)));

        String response = send(fixture.get("input").toString())
                .andExpect(status().isOk())
                .andReturn().getResponse().getContentAsString();

        assertThat(JSON.readTree(response)).isEqualTo(fixture.get("expected"));
    }

    // Requirement: fields the service does not know are ignored, so Fastify can send more without breaking Java.
    @Test
    void unknownTopLevelFieldsAreIgnored() throws Exception {
        send(VALID.replace("\"status\"", "\"gameId\":\"g1\",\"status\"")).andExpect(status().isOk());
    }

    // ---- the secret ------------------------------------------------------------------------------

    // Requirement: a request without the exact shared secret gets 401 and is never summarized.
    @ParameterizedTest(name = "secret \"{0}\"")
    @ValueSource(strings = {"", "wrong", "test-secret-012345678", "test-secret-01234567890", "TEST-SECRET-0123456789"})
    void wrongSecretIsRejected(String secret) throws Exception {
        mvc.perform(post("/v1/summaries").header(SecretFilter.HEADER, secret).contentType(MediaType.APPLICATION_JSON).content(VALID))
                .andExpect(status().isUnauthorized())
                .andExpect(jsonPath("$.title").value("Unauthorized"))
                .andExpect(jsonPath("$.killTotal").doesNotExist());
    }

    // Requirement: a request with no secret header gets 401.
    @Test
    void missingSecretIsRejected() throws Exception {
        mvc.perform(post("/v1/summaries").contentType(MediaType.APPLICATION_JSON).content(VALID))
                .andExpect(status().isUnauthorized());
    }

    // Requirement: GET /health needs no secret, so Render can check the service is up.
    @Test
    void healthNeedsNoSecret() throws Exception {
        mvc.perform(get("/health")).andExpect(status().isOk());
    }

    // ---- unreadable bodies -----------------------------------------------------------------------

    // Requirement: a body that is not JSON gets 400 with a plain message and no parser internals or stack trace.
    @Test
    void malformedJsonIsRejectedWithoutInternals() throws Exception {
        send("{\"status\": \"won\", ")
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.title").value("Unreadable input"))
                .andExpect(content().string(not(containsString("Exception"))))
                .andExpect(content().string(not(containsString("jackson"))));
    }

    // Requirement: a value of the wrong type gets 400; nothing is quietly converted ("5" to 5, 2.5 to 2, "true" to true).
    @ParameterizedTest(name = "{0}")
    @ValueSource(strings = {"\"round\":\"five\"", "\"round\":[5]", "\"round\":{}", "\"round\":\"5\"", "\"round\":2.5",
            "\"level\":1.5", "\"alive\":\"true\"", "\"alive\":1", "\"status\":5"})
    void wrongValueTypeIsRejected(String bad) throws Exception {
        String field = bad.substring(1, bad.indexOf('"', 1));
        String body = VALID.replaceFirst("\"" + field + "\":(\"[^\"]*\"|[^,}]+)", java.util.regex.Matcher.quoteReplacement(bad));
        assertThat(body).as("test setup changed the body").isNotEqualTo(VALID);

        send(body).andExpect(status().isBadRequest());
    }

    // Requirement: a body that is not sent as JSON gets 415.
    @Test
    void nonJsonContentTypeIsRejected() throws Exception {
        mvc.perform(post("/v1/summaries").header(SecretFilter.HEADER, SECRET).contentType(MediaType.TEXT_PLAIN).content(VALID))
                .andExpect(status().isUnsupportedMediaType());
    }

    // ---- validation rules ------------------------------------------------------------------------

    // Requirement: each missing top-level field gets 400 naming that field (a missing round must not become 0).
    @ParameterizedTest(name = "without {0}")
    @ValueSource(strings = {"status", "round", "survivors", "events"})
    void missingFieldIsRejectedAndNamed(String field) throws Exception {
        ObjectNode node = (ObjectNode) JSON.readTree(VALID);
        node.remove(field);

        send(node.toString())
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.title").value("Invalid input"))
                .andExpect(jsonPath("$.errors").value(hasItem(field + ": must not be null")));
    }

    // Requirement: a status other than active, won or lost gets 400.
    @Test
    void unknownStatusIsRejected() throws Exception {
        send(VALID.replace("\"won\"", "\"paused\""))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.errors").value(hasItem("status: must be active, won or lost")));
    }

    // Requirement: a negative or absurd round gets 400.
    @ParameterizedTest(name = "round {0}")
    @ValueSource(strings = {"-1", "10001"})
    void roundOutOfRangeIsRejected(String round) throws Exception {
        send(VALID.replace("\"round\":5", "\"round\":" + round)).andExpect(status().isBadRequest());
    }

    // Requirement: more than six survivors gets 400.
    @Test
    void moreThanSixSurvivorsIsRejected() throws Exception {
        String one = "{\"id\":\"sX\",\"charId\":\"dana\",\"owner\":\"p0\",\"level\":0,\"xp\":0,\"alive\":true}";
        StringBuilder seven = new StringBuilder();
        for (int i = 0; i < 7; i++) seven.append(i == 0 ? "" : ",").append(one.replace("sX", "s" + i));
        String body = VALID.replaceFirst("\"survivors\":\\[.*?\\],", "\"survivors\":[" + seven + "],");

        send(body).andExpect(status().isBadRequest()).andExpect(jsonPath("$.errors[0]").value(containsString("survivors")));
    }

    // Requirement: two survivors with the same id get 400 instead of being merged.
    @Test
    void duplicateSurvivorIdsAreRejected() throws Exception {
        String s = "{\"id\":\"s1\",\"charId\":\"dana\",\"owner\":\"p0\",\"level\":0,\"xp\":0,\"alive\":true}";
        String body = VALID.replaceFirst("\"survivors\":\\[.*?\\],", "\"survivors\":[" + s + "," + s + "],");

        send(body).andExpect(status().isBadRequest()).andExpect(jsonPath("$.errors").value(hasItem("survivorIdsUnique: survivor ids must be unique")));
    }

    // Requirement: each survivor field is checked: present, not blank, numbers in range.
    @ParameterizedTest(name = "{0}")
    @ValueSource(strings = {"\"id\":\"\"", "\"id\":null", "\"level\":-1", "\"xp\":-5", "\"alive\":null", "\"owner\":\"   \""})
    void badSurvivorFieldIsRejected(String bad) throws Exception {
        String field = bad.substring(1, bad.indexOf('"', 1));
        String body = VALID.replaceFirst("\"" + field + "\":(\"[^\"]*\"|[^,}]+)", java.util.regex.Matcher.quoteReplacement(bad));
        assertThat(body).as("test setup changed the body").isNotEqualTo(VALID);

        send(body).andExpect(status().isBadRequest()).andExpect(jsonPath("$.errors[0]").value(containsString("survivors[0]." + field)));
    }

    // Requirement: a null entry in the event list gets 400.
    @Test
    void nullEventIsRejected() throws Exception {
        send(VALID.replace("\"events\":[", "\"events\":[null,")).andExpect(status().isBadRequest());
    }

    // ---- size ------------------------------------------------------------------------------------

    // Requirement: a body over the size limit (2 MiB) gets 413 before it is read.
    @Test
    void bodyOverLimitIsRejected() throws Exception {
        String pad = "x".repeat(2 * 1024 * 1024);
        send(VALID.replace("\"type\":\"zombie_killed\"", "\"type\":\"zombie_killed\",\"pad\":\"" + pad + "\""))
                .andExpect(status().isPayloadTooLarge());
    }

    // Requirement: a POST that does not say how large its body is gets 411.
    @Test
    void bodyWithoutLengthIsRejected() throws Exception {
        mvc.perform(post("/v1/summaries").header(SecretFilter.HEADER, SECRET).contentType(MediaType.APPLICATION_JSON))
                .andExpect(status().isLengthRequired());
    }

    // Requirement: GET on the summaries path gets 405, not a summary or a crash.
    @Test
    void wrongMethodIsRejected() throws Exception {
        mvc.perform(get("/v1/summaries").header(SecretFilter.HEADER, SECRET)).andExpect(status().isMethodNotAllowed());
    }
}
