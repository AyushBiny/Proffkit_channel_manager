import type { Writable } from "node:stream";
import type { FastifyLoggerOptions } from "fastify";
import pino, { type Logger, type LoggerOptions } from "pino";

export const REDACTED_FIELDS = [
  "authorization",
  "user-api-key",
  "password",
  "token",
  "guest_phone",
  "guest_email",
] as const;

export const REDACT_CENSOR = "[Redacted]" as const;

function buildMultiDepthRedactPaths(fields: readonly string[]): string[] {
  const paths = new Set<string>();

  for (const field of fields) {
    const needsBrackets = !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(field);
    if (needsBrackets) {
      paths.add(`["${field}"]`);
      paths.add(`*["${field}"]`);
      paths.add(`*.*["${field}"]`);
      paths.add(`*.*.*["${field}"]`);
      paths.add(`req.headers["${field}"]`);
      paths.add(`headers["${field}"]`);
    } else {
      paths.add(field);
      paths.add(`*.${field}`);
      paths.add(`*.*.${field}`);
      paths.add(`*.*.*.${field}`);
      paths.add(`req.headers.${field}`);
      paths.add(`req.headers["${field}"]`);
      paths.add(`headers.${field}`);
    }
  }

  return Array.from(paths);
}

export const LOG_REDACT_PATHS: readonly string[] =
  buildMultiDepthRedactPaths(REDACTED_FIELDS);

export interface CreateLoggerOptionsInput {
  level?: string;
  stream?: Writable;
  name?: string;
}

export type CloudWorkerLoggerOptions = FastifyLoggerOptions &
  LoggerOptions & {
    stream?: Writable;
  };

/**
 * Builds Fastify-compatible Pino logger options with multi-depth `[Redacted]`
 * scrubbing for credentials and guest PII.
 */
export function createLoggerOptions(
  input: CreateLoggerOptionsInput = {},
): CloudWorkerLoggerOptions {
  const options: CloudWorkerLoggerOptions = {
    level: input.level ?? "info",
    redact: {
      paths: [...LOG_REDACT_PATHS],
      censor: REDACT_CENSOR,
    },
    serializers: {
      req(request) {
        return {
          id: request.id,
          method: request.method,
          url: request.url,
          headers: request.headers,
        };
      },
      res(reply) {
        return {
          statusCode: reply.statusCode,
        };
      },
    },
  };

  if (input.name !== undefined) {
    options.name = input.name;
  }

  if (input.stream !== undefined) {
    options.stream = input.stream;
  }

  return options;
}

/**
 * Creates a standalone Pino logger (for BullMQ worker and cron processes)
 * sharing the exact same redaction rules as Fastify.
 */
export function createStandaloneLogger(
  input: CreateLoggerOptionsInput = {},
): Logger {
  const baseOptions: LoggerOptions = {
    level: input.level ?? "info",
    redact: {
      paths: [...LOG_REDACT_PATHS],
      censor: REDACT_CENSOR,
    },
  };

  if (input.name !== undefined) {
    baseOptions.name = input.name;
  }

  if (input.stream !== undefined) {
    return pino(baseOptions, input.stream);
  }

  return pino(baseOptions);
}
