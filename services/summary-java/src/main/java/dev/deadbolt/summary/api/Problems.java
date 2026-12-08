package dev.deadbolt.summary.api;

import java.io.IOException;

import jakarta.servlet.http.HttpServletResponse;

/**
 * Writes a problem response by hand. Filters run before Spring MVC, so {@link ApiErrors} cannot help them;
 * this keeps their errors in the same JSON shape. Only fixed strings are passed in, so nothing needs escaping.
 */
final class Problems {

    private Problems() {}

    static void write(HttpServletResponse res, int status, String title, String detail) throws IOException {
        res.setStatus(status);
        res.setContentType("application/problem+json");
        res.setCharacterEncoding("UTF-8");
        res.getWriter().write("{\"status\":" + status + ",\"title\":\"" + title + "\",\"detail\":\"" + detail + "\"}");
    }
}
