# The summary service as a container. Build from this folder:
#   docker build -t deadbolt-summary services/summary-java
#   docker run --rm -p 8788:8788 -e SUMMARY_SECRET=<16+ characters> deadbolt-summary
# Tests are not run here (they read ../../fixtures, outside this folder); CI runs them before anything ships.

# ---- Stage 1: build the jar with the full JDK and the Maven wrapper ----
FROM eclipse-temurin:21-jdk AS build
WORKDIR /src
# Copy only what decides the dependencies first, so Docker can reuse the downloaded
# dependencies layer when only the Java source changes.
COPY .mvn/ .mvn/
COPY mvnw pom.xml ./
RUN chmod +x mvnw && ./mvnw -q -B dependency:go-offline
COPY src/ src/
RUN ./mvnw -q -B -DskipTests package && cp target/summary-*.jar /src/app.jar

# ---- Stage 2: run it on the smaller JRE, as a user without root rights ----
FROM eclipse-temurin:21-jre
WORKDIR /app
RUN useradd --system --no-create-home summary
COPY --from=build /src/app.jar app.jar
USER summary
# The app reads PORT (default 8788) and SUMMARY_SECRET (required; startup fails without it).
ENV PORT=8788
EXPOSE 8788
# Size the heap from the container's memory limit (free hosts give about 512 MB),
# and use the simple serial collector, which suits one small CPU.
ENTRYPOINT ["java", "-XX:MaxRAMPercentage=75", "-XX:+UseSerialGC", "-jar", "app.jar"]
