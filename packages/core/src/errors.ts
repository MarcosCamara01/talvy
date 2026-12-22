export type TalvyErrorCode =
  | "INVALID_ENTITY"
  | "INVALID_INPUT"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "UNKNOWN_REF"
  | "STALE_REF"
  | "CONFIRMATION_REQUIRED"
  | "CONFIRMATION_INVALID"
  | "CONFIRMATION_EXPIRED"
  | "CONFIRMATION_CONSUMED"
  | "CONFLICT"
  | "INTERNAL_ERROR";

export const DEFAULT_HTTP_STATUS_BY_CODE: Readonly<Record<TalvyErrorCode, number>> = {
  INVALID_ENTITY: 400,
  INVALID_INPUT: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  UNKNOWN_REF: 404,
  STALE_REF: 409,
  CONFIRMATION_REQUIRED: 409,
  CONFIRMATION_INVALID: 400,
  CONFIRMATION_EXPIRED: 410,
  CONFIRMATION_CONSUMED: 409,
  CONFLICT: 409,
  INTERNAL_ERROR: 500,
};

export interface TalvyErrorOptions {
  readonly httpStatus?: number;
  readonly details?: unknown;
  readonly hint?: string;
  readonly cause?: unknown;
}

export interface TalvyPublicErrorJson {
  readonly error: {
    readonly code: TalvyErrorCode;
    readonly message: string;
    readonly hint?: string;
  };
}

export interface TalvyErrorJson {
  readonly name: "TalvyError";
  readonly code: TalvyErrorCode;
  readonly message: string;
  readonly httpStatus: number;
  readonly hint?: string;
  readonly details?: unknown;
}

export class TalvyError extends Error {
  override readonly name = "TalvyError";
  readonly code: TalvyErrorCode;
  readonly httpStatus: number;
  readonly hint?: string;
  readonly details?: unknown;

  constructor(code: TalvyErrorCode, message: string, options?: TalvyErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.code = code;
    this.httpStatus = options?.httpStatus ?? DEFAULT_HTTP_STATUS_BY_CODE[code];
    if (options?.hint !== undefined) {
      this.hint = options.hint;
    }
    if (options?.details !== undefined) {
      this.details = options.details;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }

  toPublicJson(): TalvyPublicErrorJson {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.hint !== undefined ? { hint: this.hint } : {}),
      },
    };
  }

  toJSON(): TalvyErrorJson {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      httpStatus: this.httpStatus,
      ...(this.hint !== undefined ? { hint: this.hint } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function isTalvyError(value: unknown): value is TalvyError {
  return value instanceof TalvyError;
}
