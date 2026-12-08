package dev.deadbolt.summary.api;

import static java.nio.charset.StandardCharsets.UTF_8;

import java.io.IOException;
import java.security.MessageDigest;

import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import dev.deadbolt.summary.SummaryProperties;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

/**
 * Every request except GET /health must carry the shared secret in the x-summary-secret header, or it gets 401.
 * A filter runs before routing, like a Fastify onRequest hook. {@code @Order(1)}: this runs first.
 */
@Component
@Order(1)
public class SecretFilter extends OncePerRequestFilter {

    public static final String HEADER = "x-summary-secret";
    static final int MIN_LENGTH = 16;

    private final byte[] secret;

    /** Spring passes in the settings. A missing or short secret stops the service from starting at all. */
    public SecretFilter(SummaryProperties props) {
        String s = props.secret();
        if (s == null || s.length() < MIN_LENGTH) {
            throw new IllegalStateException("SUMMARY_SECRET must be set, at least " + MIN_LENGTH + " characters");
        }
        this.secret = s.getBytes(UTF_8);
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest req) {
        return "/health".equals(req.getRequestURI());
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        String given = req.getHeader(HEADER);
        // MessageDigest.isEqual takes the same time however many characters match, so the secret
        // cannot be guessed one character at a time by measuring response times.
        if (given == null || !MessageDigest.isEqual(secret, given.getBytes(UTF_8))) {
            Problems.write(res, 401, "Unauthorized", "Missing or wrong x-summary-secret header.");
            return;
        }
        chain.doFilter(req, res);
    }
}
