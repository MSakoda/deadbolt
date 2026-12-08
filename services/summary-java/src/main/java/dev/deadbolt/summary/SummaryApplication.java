package dev.deadbolt.summary;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.EnableConfigurationProperties;

/**
 * The entry point. Like apps/server/src/index.ts: start the server and listen.
 * {@code @SpringBootApplication} tells Spring to scan this package and everything under it for
 * classes such as controllers, create them, and wire them together.
 * {@code @EnableConfigurationProperties} fills the {@link SummaryProperties} record from application.properties.
 * (Named explicitly, not scanned for, so the web-layer tests get it too: they skip scanning.)
 */
@SpringBootApplication
@EnableConfigurationProperties(SummaryProperties.class)
public class SummaryApplication {

    public static void main(String[] args) {
        SpringApplication.run(SummaryApplication.class, args);
    }
}
