import type { ActionExecutionResult, CardDescriptor } from "@talvy/core/client";
import type { CardActionInput } from "./controller.js";
import type { TalvyClient } from "./rpc.js";

export interface TalvyCardViewProps<TRow = Record<string, unknown>> {
  readonly card: CardDescriptor<TRow>;
  readonly busy: boolean;
  readonly error: string | null;
  readonly patchQuery: (
    patch: Readonly<Record<string, unknown>>,
  ) => Promise<CardDescriptor<TRow>>;
  readonly runAction: (
    action: string,
    input?: CardActionInput,
  ) => Promise<ActionExecutionResult>;
  readonly confirmAction: (
    confirmationId: string,
  ) => Promise<ActionExecutionResult>;
  readonly client: TalvyClient;
}

export type TalvyVanillaRenderer<TRow = Record<string, unknown>> = (
  container: HTMLElement | ShadowRoot,
  props: TalvyCardViewProps<TRow>,
) => void | (() => void);

const viewRegistry = new Map<string, TalvyVanillaRenderer>();

export function registerTalvyView(
  entity: string,
  renderer: TalvyVanillaRenderer,
): () => void {
  viewRegistry.set(entity, renderer);
  return () => {
    if (viewRegistry.get(entity) === renderer) {
      viewRegistry.delete(entity);
    }
  };
}

export function getTalvyView(entity: string): TalvyVanillaRenderer | undefined {
  return viewRegistry.get(entity);
}

export function clearTalvyViews(): void {
  viewRegistry.clear();
}
