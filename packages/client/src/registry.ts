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

export type TalvyViewListener = (entity: string) => void;

const viewRegistry = new Map<string, TalvyVanillaRenderer>();
const viewListeners = new Set<TalvyViewListener>();

function notifyViewChange(entity: string): void {
  for (const listener of [...viewListeners]) {
    listener(entity);
  }
}

export function subscribeTalvyViews(listener: TalvyViewListener): () => void {
  viewListeners.add(listener);
  return () => {
    viewListeners.delete(listener);
  };
}

export function registerTalvyView(
  entity: string,
  renderer: TalvyVanillaRenderer,
): () => void {
  viewRegistry.set(entity, renderer);
  notifyViewChange(entity);
  return () => {
    if (viewRegistry.get(entity) === renderer) {
      viewRegistry.delete(entity);
      notifyViewChange(entity);
    }
  };
}

export function getTalvyView(entity: string): TalvyVanillaRenderer | undefined {
  return viewRegistry.get(entity);
}

export function clearTalvyViews(): void {
  const entities = [...viewRegistry.keys()];
  viewRegistry.clear();
  for (const entity of entities) {
    notifyViewChange(entity);
  }
}
