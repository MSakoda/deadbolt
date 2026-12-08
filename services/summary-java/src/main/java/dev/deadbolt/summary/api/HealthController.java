package dev.deadbolt.summary.api;

import java.util.Map;

import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

/**
 * GET /health answers {"status":"ok"} while the service is up. Render and the Fastify server use it
 * to check the service is alive. In Fastify this would be: app.get('/health', () => ({ status: 'ok' })).
 */
@RestController
public class HealthController {

    @GetMapping("/health")
    public Map<String, String> health() {
        return Map.of("status", "ok");
    }
}
