import type { CardActionInput } from "@talvy/client";
import type { ActionExecutionResult, CardDescriptor } from "@talvy/core/client";
import type { ComponentType, JSXElementConstructor } from "react";

export interface EntityViewProps<TRow = Record<string, unknown>> {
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
}

export interface EntityViewRegistration<TRow = Record<string, unknown>> {
  readonly entity: string;
  readonly Component: ComponentType<EntityViewProps<TRow>>;
}

/** A view with any row type. The view may only need props that Talvy passes. */
export interface AnyEntityViewRegistration {
  readonly entity: string;
  readonly Component: JSXElementConstructor<EntityViewProps<never>>;
}

export function defineEntityView<TRow = Record<string, unknown>>(
  entity: string,
  Component: ComponentType<EntityViewProps<TRow>>,
): EntityViewRegistration<TRow> {
  return { entity, Component };
}
