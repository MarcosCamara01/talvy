export type PrismaWhereInput = Readonly<Record<string, unknown>>;
export type PrismaSelectInput = Readonly<Record<string, unknown>>;
export type PrismaOrderByInput =
  | Readonly<Record<string, unknown>>
  | readonly Readonly<Record<string, unknown>>[];

export interface PrismaFindManyArgs {
  readonly where?: PrismaWhereInput;
  readonly select?: PrismaSelectInput;
  readonly distinct?: readonly string[];
  readonly orderBy?: PrismaOrderByInput;
  readonly skip?: number;
  readonly take?: number;
}

export interface PrismaCountArgs {
  readonly where?: PrismaWhereInput;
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

export interface PrismaDeleteManyArgs {
  readonly where: PrismaWhereInput;
}

export interface PrismaBatchPayload {
  readonly count: number;
}

// Contravariant `never` argument types allow real generated Prisma 6/7 generic delegates
// (whose methods use `SelectSubset<T, ...>`) to assign structurally under strict TypeScript
// without `any` or casts. All return values are validated at runtime boundaries.
export interface PrismaModelDelegate {
  findMany(args?: never): PromiseLike<unknown>;
  count(args?: never): PromiseLike<unknown>;
  findFirst?(args?: never): PromiseLike<unknown>;
  findUnique?(args: never): PromiseLike<unknown>;
  aggregate?(args: never): PromiseLike<unknown>;
  create?(args: never): PromiseLike<unknown>;
  upsert?(args: never): PromiseLike<unknown>;
  update?(args: never): PromiseLike<unknown>;
  updateMany?(args: never): PromiseLike<unknown>;
  delete?(args: never): PromiseLike<unknown>;
  deleteMany?(args?: never): PromiseLike<unknown>;
}

export interface PrismaSessionModelDelegate {
  findUnique(args: never): PromiseLike<unknown>;
  upsert(args: never): PromiseLike<unknown>;
  update(args: never): PromiseLike<unknown>;
}

export interface PrismaRefModelDelegate {
  create(args: never): PromiseLike<unknown>;
  findFirst(args?: never): PromiseLike<unknown>;
  findMany(args?: never): PromiseLike<unknown>;
  updateMany(args: never): PromiseLike<unknown>;
}

export interface PrismaLedgerEntryModelDelegate {
  create(args: never): PromiseLike<unknown>;
  findMany(args?: never): PromiseLike<unknown>;
}

export interface PrismaUiEventModelDelegate {
  create(args: never): PromiseLike<unknown>;
  findMany(args?: never): PromiseLike<unknown>;
  updateMany(args: never): PromiseLike<unknown>;
}

export interface PrismaConfirmationModelDelegate {
  create(args: never): PromiseLike<unknown>;
  findFirst(args?: never): PromiseLike<unknown>;
  updateMany(args: never): PromiseLike<unknown>;
}

export interface PrismaUiStateModelDelegate {
  findMany(args?: never): PromiseLike<unknown>;
  upsert(args: never): PromiseLike<unknown>;
  deleteMany(args?: never): PromiseLike<unknown>;
}

export type PrismaTransactionClientLike = object;

export interface PrismaTransactionOptions {
  readonly isolationLevel?: "RepeatableRead" | "Serializable";
}

export interface PrismaClientLike<
  TTx extends PrismaTransactionClientLike = PrismaTransactionClientLike,
> {
  $transaction<TResult>(
    fn: (tx: TTx) => Promise<TResult>,
    options?: PrismaTransactionOptions,
  ): Promise<TResult>;
}

export interface PrismaSessionStoreTx {
  readonly talvySession: PrismaSessionModelDelegate;
  readonly talvyRef: PrismaRefModelDelegate;
  readonly talvyLedgerEntry: PrismaLedgerEntryModelDelegate;
  readonly talvyUiEvent: PrismaUiEventModelDelegate;
  readonly talvyConfirmation: PrismaConfirmationModelDelegate;
  readonly talvyUiState: PrismaUiStateModelDelegate;
}

export interface PrismaSessionStoreClient<
  TTx extends PrismaSessionStoreTx = PrismaSessionStoreTx,
> extends PrismaClientLike<TTx>, PrismaSessionStoreTx {}
