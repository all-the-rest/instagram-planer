/** Stable error codes are part of the CLI/API contract. */
export const ERROR_CODES = {
  usage: "usage",
  unauthorized: "unauthorized",
  notFound: "not_found",
  conflict: "conflict",
  validation: "validation",
  policy: "policy",
  blocked: "blocked",
  unavailable: "unavailable",
  internal: "internal",
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.details = details;
  }
}

/** Stable process exit codes per error class. */
export const EXIT_CODES: Record<ErrorCode, number> = {
  usage: 2,
  unauthorized: 9,
  validation: 3,
  not_found: 4,
  conflict: 5,
  policy: 6,
  blocked: 7,
  unavailable: 8,
  internal: 1,
};
