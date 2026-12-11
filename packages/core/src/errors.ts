export interface ErrorEnvelope {
  errors: {
    code: string;
    title: string;
    details?: Record<string, string[]> | unknown;
  };
}

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly title: string;
  readonly details?: Record<string, string[]> | unknown;

  constructor(
    statusCode: number,
    code: string,
    title: string,
    details?: Record<string, string[]> | unknown,
  ) {
    super(title);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
    this.title = title;
    if (details !== undefined) {
      this.details = details;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class ValidationError extends AppError {
  constructor(
    title = "Validation failed",
    details?: Record<string, string[]> | unknown,
    code = "VALIDATION_ERROR",
  ) {
    super(422, code, title, details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(
    title = "Unauthorized",
    details?: Record<string, string[]> | unknown,
    code = "UNAUTHORIZED",
  ) {
    super(401, code, title, details);
  }
}

export class ForbiddenError extends AppError {
  constructor(
    title = "Forbidden",
    details?: Record<string, string[]> | unknown,
    code = "FORBIDDEN",
  ) {
    super(403, code, title, details);
  }
}

export class ConflictError extends AppError {
  constructor(
    title = "Conflict",
    details?: Record<string, string[]> | unknown,
    code = "CONFLICT",
  ) {
    super(409, code, title, details);
  }
}

export class RateLimitError extends AppError {
  constructor(
    title = "Too many requests",
    details?: Record<string, string[]> | unknown,
    code = "RATE_LIMIT_EXCEEDED",
  ) {
    super(429, code, title, details);
  }
}

export function toErrorEnvelope(
  error: Pick<AppError, "code" | "title" | "details">,
): ErrorEnvelope {
  const payload: ErrorEnvelope["errors"] = {
    code: error.code,
    title: error.title,
  };
  if (error.details !== undefined) {
    payload.details = error.details;
  }
  return { errors: payload };
}
