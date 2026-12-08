package dev.deadbolt.summary.api;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.WebMvcTest;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.web.servlet.MockMvc;

/**
 * Requirement: while the service is running, GET /health answers 200 with {"status":"ok"}.
 * {@code @WebMvcTest} starts only the web layer (no real port), and MockMvc sends fake requests to it,
 * the way the Fastify tests use app.inject().
 */
@WebMvcTest(HealthController.class)
@TestPropertySource(properties = "summary.secret=test-secret-0123456789")
class HealthControllerTest {

    @Autowired
    private MockMvc mvc;

    @Test
    void healthAnswersOkWhileRunning() throws Exception {
        mvc.perform(get("/health"))
            .andExpect(status().isOk())
            .andExpect(jsonPath("$.status").value("ok"));
    }
}
