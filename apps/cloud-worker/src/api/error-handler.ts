import { AppError, toErrorEnvelope } from "@proffkit/core";
import type { FastifyError, FastifyInstance } from "fastify";
import { ZodError } from "zod";

function formatZodIssues(error: ZodError): Record<string, string[]> {
  const details: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = issue.path.length > 0 ? issue.path.join(".") : "_root";
    const existing = details[key];
    if (existing !== undefined) {
      existing.push(issue.message);
    } else {
      details[key] = [issue.message];
    }
  }
  return details;
}

function isMalformedPayloadError(error: FastifyError): boolean {
  if (error instanceof SyntaxError) {
    return true;
  }

  if (
    error.code === "FST_ERR_CTP_INVALID_JSON_BODY" ||
    error.code === "FST_ERR_CTP_EMPTY_JSON_BODY" ||
    error.code === "FST_ERR_VALIDATION"
  ) {
    return true;
  }

  if (
    error.statusCode === 400 &&
    typeof error.code === "string" &&
    error.code.startsWith("FST_ERR_CTP_")
  ) {
    return true;
  }

  return false;
}

/**
 * Registers canonical error and 404 handlers on a Fastify instance.
 * Guarantees zero stack traces or internal SQL/constraint leaks on 500 responses.
 */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof AppError) {
      if (error.statusCode >= 500) {
        request.log.error(
          { err: error, code: error.code },
          "Application server error",
        );
      } else {
        request.log.warn(
          { err: error, code: error.code },
          "Application client error",
        );
      }
      return reply.status(error.statusCode).send(toErrorEnvelope(error));
    }

    if (error instanceof ZodError) {
      const details = formatZodIssues(error);
      request.log.warn({ details }, "Zod validation failed");
      return reply.status(422).send({
        errors: {
          code: "VALIDATION_ERROR",
          title: "Validation failed",
          details,
        },
      });
    }

    if (isMalformedPayloadError(error)) {
      request.log.warn({ errCode: error.code }, "Malformed request payload");
      return reply.status(422).send({
        errors: {
          code: "VALIDATION_ERROR",
          title: "Malformed request payload",
          details: {
            body: ["Request body must be valid JSON"],
          },
        },
      });
    }

    // Unexpected internal error: log full error + stack strictly on the server,
    // and return a completely sanitized generic 500 envelope to the client.
    request.log.error({ err: error }, "Unhandled internal server error");
    return reply.status(500).send({
      errors: {
        code: "INTERNAL_SERVER_ERROR",
        title: "Internal server error",
      },
    });
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply.status(404).send({
      errors: {
        code: "NOT_FOUND",
        title: "Route not found",
      },
    });
  });
}
