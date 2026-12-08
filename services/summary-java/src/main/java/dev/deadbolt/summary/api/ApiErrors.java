package dev.deadbolt.summary.api;

import java.util.List;
import java.util.stream.Stream;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.HttpStatusCode;
import org.springframework.http.ProblemDetail;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.bind.MethodArgumentNotValidException;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.context.request.WebRequest;
import org.springframework.web.servlet.mvc.method.annotation.ResponseEntityExceptionHandler;

/**
 * Turns every error into a small JSON "problem" (RFC 9457: status, title, detail) and never a stack trace.
 * Like a Fastify setErrorHandler. The base class already maps Spring's standard errors (wrong method 405,
 * wrong content type 415, unknown path 404) to problems; this class adds clear messages for the ones we expect.
 */
@RestControllerAdvice
public class ApiErrors extends ResponseEntityExceptionHandler {

    private static final Logger log = LoggerFactory.getLogger(ApiErrors.class);

    /** The JSON parsed but broke a validation rule: 400, listing each broken rule as "field: message". */
    @Override
    protected ResponseEntity<Object> handleMethodArgumentNotValid(
            MethodArgumentNotValidException ex, HttpHeaders headers, HttpStatusCode status, WebRequest request) {
        List<String> errors = Stream.concat(
                        ex.getBindingResult().getFieldErrors().stream().map(e -> e.getField() + ": " + e.getDefaultMessage()),
                        ex.getBindingResult().getGlobalErrors().stream().map(e -> e.getDefaultMessage()))
                .sorted()
                .toList();
        ProblemDetail body = ProblemDetail.forStatusAndDetail(HttpStatus.BAD_REQUEST, "The request body broke a validation rule.");
        body.setTitle("Invalid input");
        body.setProperty("errors", errors);
        return ResponseEntity.badRequest().body(body);
    }

    /** The body was not JSON, or a value had the wrong type ("round": "five"): 400 without the parser's internals. */
    @Override
    protected ResponseEntity<Object> handleHttpMessageNotReadable(
            HttpMessageNotReadableException ex, HttpHeaders headers, HttpStatusCode status, WebRequest request) {
        ProblemDetail body = ProblemDetail.forStatusAndDetail(
                HttpStatus.BAD_REQUEST, "The request body is not valid JSON, or a value has the wrong type.");
        body.setTitle("Unreadable input");
        return ResponseEntity.badRequest().body(body);
    }

    /** Anything else is our bug: log it for us, tell the caller nothing about the internals. */
    @ExceptionHandler(Exception.class)
    public ResponseEntity<ProblemDetail> unexpected(Exception ex) {
        log.error("unexpected error while summarizing", ex);
        ProblemDetail body = ProblemDetail.forStatusAndDetail(HttpStatus.INTERNAL_SERVER_ERROR, "Something went wrong.");
        body.setTitle("Internal error");
        return ResponseEntity.internalServerError().body(body);
    }
}
