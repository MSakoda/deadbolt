# Deadbolt summary service (Java)

A small Spring Boot service that does one job: given a finished game's survivors and event log, it
returns the end-of-game summary (kills, wounds, heals, doors, objectives). It is a Java port of
`summarize` in `packages/engine/src/summary.ts`. The game does not need it: the Fastify server works out
summaries in TypeScript unless told otherwise, and falls back to TypeScript whenever this service is
down, slow or wrong.

## API

| Method | Path | Auth | Answer |
|---|---|---|---|
| `GET` | `/health` | none | `{"status":"ok"}` |
| `POST` | `/v1/summaries` | header `x-summary-secret` | the summary (200), or an RFC 9457 problem: 400 bad input, 401 wrong secret, 411 no length, 413 too large, 415 not JSON |

The request body is a `SummaryInput`, the same shape as the `input` of every file in `fixtures/summary/`.

## Settings (environment variables)

| Name | Default | Meaning |
|---|---|---|
| `SUMMARY_SECRET` | none, required | Shared with the Fastify server. At least 16 characters, or the service refuses to start. |
| `PORT` | `8788` | Port to listen on. |
| `SUMMARY_MAX_BODY_BYTES` | `2097152` (2 MB) | Largest request accepted. A long game's full log is about 30 KB. |

## Commands (run in this folder)

```
./mvnw test                # all tests: unit, HTTP, and parity against ../../fixtures/summary
./mvnw test-compile org.pitest:pitest-maven:mutationCoverage   # mutation testing; report in target/pit-reports/index.html
./mvnw spring-boot:run     # run from source (needs SUMMARY_SECRET set)
./mvnw -DskipTests package # build target/summary-0.1.0.jar
```

On Windows PowerShell use `.\mvnw.cmd` instead of `./mvnw`. Needs JDK 21; Maven itself is downloaded by the wrapper.

## Running it beside the game locally

Pick any secret of 16 or more characters and use the same value on both sides.

1. Start the Java service (PowerShell, in this folder):

   ```
   $env:SUMMARY_SECRET = "local-dev-secret-change-me"; .\mvnw.cmd spring-boot:run
   ```

   or with Docker, from the repo root:

   ```
   docker build -t deadbolt-summary services/summary-java
   docker run --rm -p 8788:8788 -e SUMMARY_SECRET=local-dev-secret-change-me deadbolt-summary
   ```

2. Add to the repo-root `.env` (git-ignored) and start the server as usual with `npm run server`:

   ```
   SUMMARY_MODE=shadow
   SUMMARY_URL=http://localhost:8788
   SUMMARY_SECRET=local-dev-secret-change-me
   ```

   The server prints `summaries: shadow mode, Java at http://localhost:8788` at startup.

3. Finish a game. In `shadow` mode players get the TypeScript summary at once and the game is saved with
   `summaryCheck: pending`; Java is asked in the background (up to 30 s, enough for a cold start) and the
   check becomes `match`, `mismatch` or `failed`. The server logs a line only when Java disagrees or fails.
   Use `SUMMARY_MODE=java` to show players Java's answer instead (TypeScript if Java fails, saved as
   `summarySource: ts-fallback`). Remove `SUMMARY_MODE`, or set it to `off`, to stop calling Java.

## How it is tested

- `core/SummarizerTest`: the rules, one test per behavior, each tied to a one-sentence requirement.
- `core/ParityTest` and `api/SummaryControllerTest`: every file in `fixtures/summary/` must give exactly
  its `expected` summary, directly and over HTTP. The TypeScript engine runs the same files
  (`packages/engine/test/summary-parity.test.ts`), so both languages are held to the same answers.
- Bad input, empty logs and unknown event types are covered in both test classes.
- CI (`.github/workflows/ci.yml`) also regenerates the fixtures and fails if they are stale, and builds
  and starts the Docker image.
