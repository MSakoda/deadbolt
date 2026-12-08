package dev.deadbolt.summary;

import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * The service's own settings, read from application.properties (the {@code summary.*} keys), which in turn
 * read environment variables. Like a typed {@code const config = { secret: process.env.SUMMARY_SECRET, ... }}.
 *
 * @param secret       shared secret expected in the x-summary-secret header
 * @param maxBodyBytes largest request body accepted
 */
@ConfigurationProperties("summary")
public record SummaryProperties(String secret, long maxBodyBytes) {}
