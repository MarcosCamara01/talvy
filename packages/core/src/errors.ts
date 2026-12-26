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

type Commitment =
  | { readonly committed?: never; readonly receiptId?: never }
  | { readonly committed: true; readonly receiptId: string };

export interface TalvyPublicErrorJson {
  readonly error: {
    readonly code: TalvyErrorCode;
    readonly message: string;
    readonly hint?: string;
  } & Commitment;
}

export type TalvyErrorJson = Commitment & {
  readonly name: "TalvyError";
  readonly code: TalvyErrorCode;
  readonly message: string;
  readonly httpStatus: number;
  readonly hint?: string;
  readonly details?: unknown;
};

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

export class TalvyPostCommitError extends TalvyError {
  readonly committed = true;
  constructor(readonly receiptId: string, cause?: unknown) {
    super("INTERNAL_ERROR", `The write committed. Do not retry. Check receipt ${receiptId}.`, { cause });
  }

  override toPublicJson() {
    return { error: { ...super.toPublicJson().error, committed: this.committed, receiptId: this.receiptId } } satisfies TalvyPublicErrorJson;
  }

  override toJSON() {
    return { ...super.toJSON(), committed: this.committed, receiptId: this.receiptId } satisfies TalvyErrorJson;
  }
}

export function isTalvyError(value: unknown): value is TalvyError {
  return value instanceof TalvyError;
}

/**
 * What a caller may see of an error. An unexpected one becomes a plain `INTERNAL_ERROR`, because its message can hold
 * SQL or data. When the server is at fault, the original goes to the server log, or nobody could find the cause.
 */
export function toPublicError(error: unknown): TalvyError {
  const publicError = isTalvyError(error) ? error : new TalvyError("INTERNAL_ERROR", "Internal server error");
  if (publicError.httpStatus >= 500) {
    console.error(error);
  }
  return publicError;
}
