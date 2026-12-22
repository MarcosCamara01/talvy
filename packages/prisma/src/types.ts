export type PrismaWhereInput = Readonly<Record<string, unknown>>;
export type PrismaSelectInput = Readonly<Record<string, unknown>>;
export type PrismaOrderByInput =
  | Readonly<Record<string, unknown>>
  | readonly Readonly<Record<string, unknown>>[];

export interface PrismaFindManyArgs {
  readonly where?: PrismaWhereInput;
  readonly select?: PrismaSelectInput;
  readonly orderBy?: PrismaOrderByInput;
  readonly take?: number;
}

export interface PrismaFindFirstArgs {
  readonly where?: PrismaWhereInput;
  readonly select?: PrismaSelectInput;
  readonly orderBy?: PrismaOrderByInput;
}

export interface PrismaAggregateArgs {
  readonly where?: PrismaWhereInput;
  readonly _count?: boolean | Readonly<Record<string, boolean>>;
  readonly _sum?: Readonly<Record<string, boolean>>;
  readonly _avg?: Readonly<Record<string, boolean>>;
  readonly _min?: Readonly<Record<string, boolean>>;
  readonly _max?: Readonly<Record<string, boolean>>;
}

export interface PrismaAggregateResult {
  readonly _count?: number | Readonly<Record<string, number | null>>;
  readonly _sum?: Readonly<Record<string, unknown>>;
  readonly _avg?: Readonly<Record<string, unknown>>;
  readonly _min?: Readonly<Record<string, unknown>>;
  readonly _max?: Readonly<Record<string, unknown>>;
}

export interface PrismaCreateArgs {
  readonly data: Readonly<Record<string, unknown>>;
  readonly select?: PrismaSelectInput;
}

export interface PrismaUpsertArgs {
  readonly where: PrismaWhereInput;
  readonly create: Readonly<Record<string, unknown>>;
  readonly update: Readonly<Record<string, unknown>>;
  readonly select?: PrismaSelectInput;
}

export interface PrismaUpdateArgs {
  readonly where: PrismaWhereInput;
  readonly data: Readonly<Record<string, unknown>>;
  readonly select?: PrismaSelectInput;
}

export interface PrismaUpdateManyArgs {
  readonly where?: PrismaWhereInput;
  readonly data: Readonly<Record<string, unknown>>;
}

export interface PrismaBatchPayload {
  readonly count: number;
}

export interface PrismaModelDelegate {
  findMany(args?: PrismaFindManyArgs): Promise<readonly Record<string, unknown>[]>;
  findFirst?(args?: PrismaFindFirstArgs): Promise<Record<string, unknown> | null>;
  findUnique?(args: {
    readonly where: PrismaWhereInput;
    readonly select?: PrismaSelectInput;
  }): Promise<Record<string, unknown> | null>;
  aggregate?(args: PrismaAggregateArgs): Promise<PrismaAggregateResult>;
  create?(args: PrismaCreateArgs): Promise<Record<string, unknown>>;
  upsert?(args: PrismaUpsertArgs): Promise<Record<string, unknown>>;
  update?(args: PrismaUpdateArgs): Promise<Record<string, unknown>>;
  updateMany?(args: PrismaUpdateManyArgs): Promise<PrismaBatchPayload>;
  delete?(args: { readonly where: PrismaWhereInput }): Promise<Record<string, unknown>>;
  deleteMany?(args?: { readonly where?: PrismaWhereInput }): Promise<PrismaBatchPayload>;
}

export interface PrismaSessionModelDelegate {
  findUnique(args: {
    readonly where: PrismaWhereInput;
  }): Promise<Record<string, unknown> | null>;
  upsert(args: PrismaUpsertArgs): Promise<Record<string, unknown>>;
  update(args: PrismaUpdateArgs): Promise<Record<string, unknown>>;
}

export interface PrismaRefModelDelegate {
  create(args: PrismaCreateArgs): Promise<Record<string, unknown>>;
  findFirst(args?: PrismaFindFirstArgs): Promise<Record<string, unknown> | null>;
  updateMany(args: PrismaUpdateManyArgs): Promise<PrismaBatchPayload>;
}

export interface PrismaLedgerEntryModelDelegate {
  create(args: PrismaCreateArgs): Promise<Record<string, unknown>>;
  findMany(args?: PrismaFindManyArgs): Promise<readonly Record<string, unknown>[]>;
}

export interface PrismaUiEventModelDelegate {
  create(args: PrismaCreateArgs): Promise<Record<string, unknown>>;
  findMany(args?: PrismaFindManyArgs): Promise<readonly Record<string, unknown>[]>;
  updateMany(args: PrismaUpdateManyArgs): Promise<PrismaBatchPayload>;
}

export interface PrismaConfirmationModelDelegate {
  create(args: PrismaCreateArgs): Promise<Record<string, unknown>>;
  findFirst(args?: PrismaFindFirstArgs): Promise<Record<string, unknown> | null>;
  updateMany(args: PrismaUpdateManyArgs): Promise<PrismaBatchPayload>;
}

export interface PrismaTransactionClientLike {
  readonly [modelName: string]: unknown;
}

export interface PrismaClientLike<
  TTx extends PrismaTransactionClientLike = PrismaTransactionClientLike,
> {
  $transaction<TResult>(fn: (tx: TTx) => Promise<TResult>): Promise<TResult>;
  readonly [modelName: string]: unknown;
}

export interface PrismaSessionStoreClient<
  TTx extends PrismaTransactionClientLike = PrismaTransactionClientLike,
> extends PrismaClientLike<TTx> {
  readonly talvySession: PrismaSessionModelDelegate;
  readonly talvyRef: PrismaRefModelDelegate;
  readonly talvyLedgerEntry: PrismaLedgerEntryModelDelegate;
  readonly talvyUiEvent: PrismaUiEventModelDelegate;
  readonly talvyConfirmation: PrismaConfirmationModelDelegate;
}
