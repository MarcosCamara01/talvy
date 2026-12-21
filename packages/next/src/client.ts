import {
  TALVY_ROUTES,
  createTalvyClient,
  type RecordLlmTurnInput,
  type TalvyActionInput,
  type TalvyActionRequest,
  type TalvyActionResponse,
  type TalvyClient,
  type TalvyClientOptions,
  type TalvyClientSnapshot,
  type TalvyClientTransport,
  type TalvyConfirmRequest,
  type TalvyErrorEnvelope,
  type TalvyQueryRequest,
  type TalvyQueryResponse,
  type TalvyRouteName,
  type TalvyRoutePath,
  type TalvyStateResponse,
} from "@talvy/client";

export interface NextTalvyClientOptions extends TalvyClientOptions {
  readonly onMutation?: () => void;
}

const DEFAULT_NEXT_ENDPOINT = "/api/talvy";

export function createNextTalvyClient(
  options?: NextTalvyClientOptions,
): TalvyClient {
  const { onMutation, ...clientOptions } = options ?? {};
  const baseClient = createTalvyClient({
    ...clientOptions,
    endpoint: clientOptions.endpoint ?? DEFAULT_NEXT_ENDPOINT,
  });

  async function act(request: TalvyActionInput): Promise<TalvyActionResponse> {
    const response = await baseClient.act(request);
    if (response.result.status === "executed") {
      onMutation?.();
    }
    return response;
  }

  function confirm(confirmationId: string): Promise<TalvyActionResponse>;
  function confirm(request: TalvyConfirmRequest): Promise<TalvyActionResponse>;
  async function confirm(
    idOrRequest: string | TalvyConfirmRequest,
  ): Promise<TalvyActionResponse> {
    const response =
      typeof idOrRequest === "string"
        ? await baseClient.confirm(idOrRequest)
        : await baseClient.confirm(idOrRequest);
    if (response.result.status === "executed") {
      onMutation?.();
    }
    return response;
  }

  return {
    ...baseClient,
    act,
    confirm,
  };
}

export { TALVY_ROUTES, createTalvyClient };
export type {
  RecordLlmTurnInput,
  TalvyActionInput,
  TalvyActionRequest,
  TalvyActionResponse,
  TalvyClient,
  TalvyClientOptions,
  TalvyClientSnapshot,
  TalvyClientTransport,
  TalvyConfirmRequest,
  TalvyErrorEnvelope,
  TalvyQueryRequest,
  TalvyQueryResponse,
  TalvyRouteName,
  TalvyRoutePath,
  TalvyStateResponse,
};
