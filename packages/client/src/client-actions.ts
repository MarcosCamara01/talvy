import { TalvyError } from "@talvy/core/client";
import type {
  TalvyAgentSurfaceMode,
  TalvyAgentSurfaceRegistration,
} from "./agent-surface.js";
import {
  acquireBrowserSurfaceHost,
  createSliceRegistrationHandle,
  resolveExplicitSurfaceTarget,
  validateGlobalName,
  waitForDocumentBody,
} from "./browser-host.js";
import {
  DEFAULT_HUMAN_QUERY_PARAM,
  isAutomatedBrowser,
  isHumanUiOverride,
} from "./browser-utils.js";
import {
  CLIENT_TALVY_RPC_PREFIX,
  createClientActionDiscoveryManifest,
  createClientActionRegistry,
  createClientActionsFetch,
  defineClientAction,
  getDefaultClientActionRegistry,
  registerClientActionBatch,
  unregisterClientActionNames,
  validateClientActionDefinition,
  type AnyClientActionDefinition,
  type ClientActionDefinition,
  type ClientActionMetadata,
  type ClientActionRegistry,
  type CreateClientActionDiscoveryManifestOptions,
  type CreateClientActionsFetchOptions,
  type DefineClientActionConfig,
} from "./client-action-core.js";
import {
  getModelContext,
  type BrowserModelContext,
  type TalvyWebMcpRegistration,
} from "./webmcp.js";
import { registerWebMcpClientActionTools } from "./webmcp-internal.js";

export {
  CLIENT_TALVY_RPC_PREFIX,
  createClientActionDiscoveryManifest,
  createClientActionRegistry,
  createClientActionsFetch,
  defineClientAction,
  getDefaultClientActionRegistry,
  type AnyClientActionDefinition,
  type ClientActionDefinition,
  type ClientActionMetadata,
  type ClientActionRegistry,
  type CreateClientActionDiscoveryManifestOptions,
  type CreateClientActionsFetchOptions,
  type DefineClientActionConfig,
};

const DEFAULT_GLOBAL_NAME = "talvy";

export interface RegisterClientActionOptions {
  readonly registry?: ClientActionRegistry;
  readonly name?: string;
  readonly description?: string;
  readonly mode?: TalvyAgentSurfaceMode;
  readonly title?: string;
  readonly globalName?: string;
  readonly humanQueryParam?: string;
  readonly target?: HTMLElement | null;
  readonly modelContext?: BrowserModelContext | null;
  readonly detectAutomatedBrowser?: () => boolean;
  readonly signal?: AbortSignal;
}

export interface RegisterClientActionsConfig extends RegisterClientActionOptions {
  readonly actions: readonly AnyClientActionDefinition[];
}

export type ClientActionsRegistration =
  | {
      readonly kind: "inactive";
      readonly reason: "not-webdriver" | "human-override" | "disposed";
      readonly registeredActions: readonly string[];
      dispose(): void;
    }
  | {
      readonly kind: "webmcp";
      readonly registration: TalvyWebMcpRegistration;
      readonly registeredActions: readonly string[];
      dispose(): void;
    }
  | {
      readonly kind: "agent-surface";
      readonly registration: TalvyAgentSurfaceRegistration;
      readonly registeredActions: readonly string[];
      dispose(): void;
    };

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function createInactiveClientActionsRegistration(
  reason: "not-webdriver" | "human-override" | "disposed",
): ClientActionsRegistration {
  return {
    kind: "inactive",
    reason,
    registeredActions: [],
    dispose() {},
  };
}

export async function registerClientActions(
  actionsOrConfig: readonly AnyClientActionDefinition[] | RegisterClientActionsConfig,
  maybeOptions?: RegisterClientActionOptions,
): Promise<ClientActionsRegistration> {
  let actions: readonly AnyClientActionDefinition[];
  let options: RegisterClientActionOptions;

  if (Array.isArray(actionsOrConfig)) {
    actions = actionsOrConfig;
    options = maybeOptions ?? {};
  } else if (
    typeof actionsOrConfig === "object" &&
    actionsOrConfig !== null &&
    Array.isArray((actionsOrConfig as RegisterClientActionsConfig).actions)
  ) {
    const { actions: configActions, ...rest } = actionsOrConfig as RegisterClientActionsConfig;
    actions = configActions;
    options = { ...rest, ...maybeOptions };
  } else {
    throw new TalvyError(
      "INVALID_INPUT",
      "registerClientActions requires an array of actions or a config object with actions",
    );
  }

  if (isAborted(options.signal)) {
    return createInactiveClientActionsRegistration("disposed");
  }

  // Validate action definitions eagerly so developer errors surface even on human browsers.
  const validatedActions: AnyClientActionDefinition[] = actions.map(
    (action) => validateClientActionDefinition(action).definition,
  );

  const humanQueryParam = options.humanQueryParam ?? DEFAULT_HUMAN_QUERY_PARAM;
  if (isHumanUiOverride(humanQueryParam)) {
    return createInactiveClientActionsRegistration("human-override");
  }

  const modelContext = getModelContext(options.modelContext);
  if (modelContext !== null) {
    const registry = options.registry ?? getDefaultClientActionRegistry();
    const addedNames = registerClientActionBatch(registry, validatedActions);
    let disposed = false;

    try {
      const rawRegistration = await registerWebMcpClientActionTools({
        actions: validatedActions,
        registry,
        modelContext,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });

      const dispose = (): void => {
        if (disposed) return;
        disposed = true;
        options.signal?.removeEventListener("abort", dispose);
        rawRegistration.dispose();
        unregisterClientActionNames(registry, addedNames);
      };

      if (isAborted(options.signal)) {
        dispose();
        return createInactiveClientActionsRegistration("disposed");
      }

      options.signal?.addEventListener("abort", dispose, { once: true });

      const registration: TalvyWebMcpRegistration = {
        supported: rawRegistration.supported,
        registeredTools: rawRegistration.registeredTools,
        dispose,
      };

      return {
        kind: "webmcp",
        registration,
        registeredActions: addedNames,
        dispose,
      };
    } catch (error) {
      unregisterClientActionNames(registry, addedNames);
      throw error;
    }
  }

  const isAutomated = (options.detectAutomatedBrowser ?? isAutomatedBrowser)();
  if (!isAutomated) {
    return createInactiveClientActionsRegistration("not-webdriver");
  }

  const globalName = validateGlobalName(options.globalName ?? DEFAULT_GLOBAL_NAME);
  const mode: TalvyAgentSurfaceMode = options.mode ?? "surface";
  resolveExplicitSurfaceTarget(mode, options.target);

  const registry = options.registry ?? getDefaultClientActionRegistry();
  const addedNames = registerClientActionBatch(registry, validatedActions);
  const token = Symbol("client-action-registration");

  const controller = new AbortController();
  const onPreMountAbort = (): void => controller.abort();
  options.signal?.addEventListener("abort", onPreMountAbort, { once: true });

  let target = resolveExplicitSurfaceTarget(mode, options.target);
  if (mode === "surface" && options.target === undefined && target === null) {
    target = await waitForDocumentBody(globalThis.document, controller.signal);
    if (isAborted(options.signal) || controller.signal.aborted) {
      options.signal?.removeEventListener("abort", onPreMountAbort);
      unregisterClientActionNames(registry, addedNames);
      return createInactiveClientActionsRegistration("disposed");
    }
    if (isHumanUiOverride(humanQueryParam)) {
      options.signal?.removeEventListener("abort", onPreMountAbort);
      unregisterClientActionNames(registry, addedNames);
      return createInactiveClientActionsRegistration("human-override");
    }
  }
  options.signal?.removeEventListener("abort", onPreMountAbort);

  const host = acquireBrowserSurfaceHost(globalName);
  let detach: () => void;
  try {
    detach = host.attachClientActions(
      {
        token,
        registry,
        ...(options.name !== undefined ? { name: options.name } : {}),
        ...(options.description !== undefined ? { description: options.description } : {}),
        ...(options.title !== undefined ? { title: options.title } : {}),
        mode,
        target,
        humanQueryParam,
      },
      controller.signal,
    );
  } catch (error) {
    unregisterClientActionNames(registry, addedNames);
    throw error;
  }

  if (isAborted(options.signal) || controller.signal.aborted) {
    detach();
    unregisterClientActionNames(registry, addedNames);
    return createInactiveClientActionsRegistration("disposed");
  }

  function dispose(): void {
    registration.dispose();
  }
  const registration = createSliceRegistrationHandle(host, detach, () => {
    options.signal?.removeEventListener("abort", dispose);
    controller.abort();
    unregisterClientActionNames(registry, addedNames);
  });
  options.signal?.addEventListener("abort", dispose, { once: true });

  return {
    kind: "agent-surface",
    registration,
    registeredActions: addedNames,
    dispose,
  };
}

export async function registerClientAction(
  action: AnyClientActionDefinition,
  options: RegisterClientActionOptions = {},
): Promise<ClientActionsRegistration> {
  return registerClientActions([action], options);
}
