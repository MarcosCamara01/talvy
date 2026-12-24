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
  type TalvyRequestOptions,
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

  function notifyMutation({ result }: TalvyActionResponse): void {
    if (result.status === "executed" || result.status === "outcome_unknown") {
      onMutation?.();
    }
  }

  async function act(
    request: TalvyActionInput,
    requestOptions?: TalvyRequestOptions,
  ): Promise<TalvyActionResponse> {
    const response = await baseClient.act(request, requestOptions);
    notifyMutation(response);
    return response;
  }

  async function confirm(
    idOrRequest: string | TalvyConfirmRequest,
    requestOptions?: TalvyRequestOptions,
  ): Promise<TalvyActionResponse> {
    const request =
      typeof idOrRequest === "string" ? { confirmationId: idOrRequest } : idOrRequest;
    const response = await baseClient.confirm(request, requestOptions);
    notifyMutation(response);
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
  TalvyRequestOptions,
  TalvyRouteName,
  TalvyRoutePath,
  TalvyStateResponse,
};
