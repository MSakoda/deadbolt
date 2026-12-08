package dev.deadbolt.summary.api;

import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RestController;

import dev.deadbolt.summary.core.GameSummary;
import dev.deadbolt.summary.core.Summarizer;
import jakarta.validation.Valid;

/**
 * POST /v1/summaries: the one endpoint. In Fastify terms:
 * {@code app.post('/v1/summaries', { schema }, (req) => summarize(req.body))}.
 *
 * <p>By the time this method runs, two filters have already checked the secret and the body size,
 * Jackson has turned the JSON into a {@link SummaryRequest}, and {@code @Valid} has checked every rule on it.
 * Any failure on the way becomes a clean error response in {@link ApiErrors}, so this stays three lines.
 */
@RestController
public class SummaryController {

    @PostMapping(path = "/v1/summaries", consumes = MediaType.APPLICATION_JSON_VALUE)
    public GameSummary summarize(@Valid @RequestBody SummaryRequest request) {
        return Summarizer.summarize(request.toInput());
    }
}
