export class AppError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly details?: unknown;

  constructor(code: string, message: string, options: { exitCode?: number; details?: unknown } = {}) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.exitCode = options.exitCode ?? 1;
    this.details = options.details;
  }
}

export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

export function fail(code: string, message: string, details?: unknown): never {
  throw new AppError(code, message, { details });
}

export function assertFound<T>(value: T | undefined | null, code: string, message: string): T {
  if (value === undefined || value === null) {
    fail(code, message);
  }
  return value;
}
