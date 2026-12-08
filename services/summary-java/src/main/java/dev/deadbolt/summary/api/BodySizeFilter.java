package dev.deadbolt.summary.api;

import java.io.IOException;

import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import dev.deadbolt.summary.SummaryProperties;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;

/**
 * Refuses a POST body before it is read if it is too large (413) or does not say its size (411).
 * Without this, a huge body would be read into memory in full before validation ever ran.
 * Like Fastify's bodyLimit option. {@code @Order(2)}: runs after the secret check.
 */
@Component
@Order(2)
public class BodySizeFilter extends OncePerRequestFilter {

    private final long maxBytes;

    public BodySizeFilter(SummaryProperties props) {
        this.maxBytes = props.maxBodyBytes();
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest req) {
        return !"POST".equals(req.getMethod());
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        long length = req.getContentLengthLong();
        if (length < 0) {
            Problems.write(res, 411, "Length Required", "Send a Content-Length header.");
            return;
        }
        if (length > maxBytes) {
            Problems.write(res, 413, "Content Too Large", "The request body is larger than this service accepts.");
            return;
        }
        chain.doFilter(req, res);
    }
}
