import {
  ROW_ACTIONS_KEY,
  cardDescriptorSchema,
  type CardDescriptor,
  type TalvyTelemetry,
} from "@talvy/core/client";
import { createCardController, type CardController } from "./controller.js";
import { isReservedKey } from "./input.js";
import { createMcpAppTransport } from "./mcp-bridge.js";
import { getTalvyView, type TalvyCardViewProps } from "./registry.js";
import { createTalvyClient, type TalvyClient } from "./rpc.js";

export interface TalvyCardChangeDetail {
  readonly card: CardDescriptor;
}

export interface TalvyTelemetryEventDetail {
  readonly telemetry: TalvyTelemetry;
}

export interface TalvyCardElementInstance extends HTMLElement {
  card: CardDescriptor | null;
  client: TalvyClient | null;
  endpoint: string;
  entity: string;
}

type TalvyTransportMode = "http" | "mcp-app";

const DEFAULT_ENDPOINT = "/api/talvy";
const DEFAULT_TAG_NAME = "talvy-card";

const DEFAULT_STYLES = `
:host {
  display: block;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  color: #111827;
}
.talvy-card {
  border: 1px solid #e5e7eb;
  border-radius: 10px;
  background: #ffffff;
  overflow: hidden;
}
.talvy-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid #e5e7eb;
  background: #f9fafb;
}
.talvy-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  text-transform: capitalize;
}
.talvy-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: #4b5563;
}
.talvy-busy {
  font-size: 12px;
  font-weight: 500;
  color: #2563eb;
}
.talvy-error {
  padding: 10px 16px;
  background: #fef2f2;
  color: #b91c1c;
  font-size: 13px;
  border-bottom: 1px solid #fecaca;
}
.talvy-confirmation {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  background: #fffbeb;
  border-bottom: 1px solid #fde68a;
  font-size: 13px;
  color: #92400e;
}
.talvy-confirm-btn {
  padding: 6px 12px;
  border: none;
  border-radius: 6px;
  background: #111827;
  color: #ffffff;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.talvy-confirm-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.talvy-table-wrap {
  overflow-x: auto;
}
.talvy-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.talvy-table th,
.talvy-table td {
  text-align: left;
  padding: 8px 12px;
  border-bottom: 1px solid #f3f4f6;
}
.talvy-table th {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: #6b7280;
}
.talvy-empty {
  margin: 0;
  padding: 16px;
  font-size: 13px;
  color: #6b7280;
}
`;

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function collectColumns(rows: readonly Record<string, unknown>[]): string[] {
  const seen = new Set<string>([ROW_ACTIONS_KEY]);
  const columns: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
    }
  }
  return columns;
}

function renderDefaultCardView(
  container: HTMLElement,
  props: TalvyCardViewProps,
): () => void {
  const doc = container.ownerDocument;
  const cleanups: Array<() => void> = [];

  container.replaceChildren();

  const cardEl = doc.createElement("section");
  cardEl.className = "talvy-card";
  cardEl.setAttribute("data-talvy-entity", props.card.entity);

  const headerEl = doc.createElement("header");
  headerEl.className = "talvy-header";

  const titleEl = doc.createElement("h3");
  titleEl.className = "talvy-title";
  titleEl.textContent = props.card.entity.replace(/\p{Bidi_Control}/gu, "");
  headerEl.appendChild(titleEl);

  const metaEl = doc.createElement("div");
  metaEl.className = "talvy-meta";

  const countEl = doc.createElement("span");
  countEl.setAttribute("data-talvy-count", String(props.card.count));
  countEl.textContent = `${props.card.count} ${props.card.count === 1 ? "item" : "items"}`;
  metaEl.appendChild(countEl);

  if (props.card.total !== null) {
    const totalEl = doc.createElement("span");
    totalEl.setAttribute("data-talvy-total", String(props.card.total));
    totalEl.textContent = `Total: ${props.card.total}`;
    metaEl.appendChild(totalEl);
  }

  if (props.busy) {
    const busyEl = doc.createElement("span");
    busyEl.className = "talvy-busy";
    busyEl.setAttribute("data-talvy-busy", "true");
    busyEl.textContent = "Loading...";
    metaEl.appendChild(busyEl);
  }

  headerEl.appendChild(metaEl);
  cardEl.appendChild(headerEl);

  if (props.error !== null) {
    const errorEl = doc.createElement("div");
    errorEl.className = "talvy-error";
    errorEl.setAttribute("role", "alert");
    errorEl.setAttribute("data-talvy-error", "true");
    errorEl.textContent = props.error;
    cardEl.appendChild(errorEl);
  }

  const pending = props.card.pendingConfirmation;
  if (pending !== undefined) {
    const confirmBar = doc.createElement("div");
    confirmBar.className = "talvy-confirmation";
    confirmBar.setAttribute("data-talvy-confirmation", pending.confirmationId);

    const summaryEl = doc.createElement("span");
    summaryEl.textContent = pending.summary.replace(/\p{Bidi_Control}/gu, "");
    confirmBar.appendChild(summaryEl);

    const confirmBtn = doc.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "talvy-confirm-btn";
    confirmBtn.setAttribute("data-talvy-confirm", pending.confirmationId);
    confirmBtn.disabled = props.busy;
    confirmBtn.textContent = "Confirm";

    const handleConfirmClick = (): void => {
      void props.confirmAction(pending.confirmationId).catch(() => {
        // Controller snapshot surfaces the error state in the card view.
      });
    };

    confirmBtn.addEventListener("click", handleConfirmClick);
    cleanups.push(() => {
      confirmBtn.removeEventListener("click", handleConfirmClick);
    });

    confirmBar.appendChild(confirmBtn);
    cardEl.appendChild(confirmBar);
  }

  if (props.card.rows.length === 0) {
    const emptyEl = doc.createElement("p");
    emptyEl.className = "talvy-empty";
    emptyEl.setAttribute("data-talvy-empty", "true");
    emptyEl.textContent = "No records found.";
    cardEl.appendChild(emptyEl);
  } else {
    const columns = collectColumns(props.card.rows);
    const tableWrap = doc.createElement("div");
    tableWrap.className = "talvy-table-wrap";

    const table = doc.createElement("table");
    table.className = "talvy-table";

    const thead = doc.createElement("thead");
    const headRow = doc.createElement("tr");
    for (const column of columns) {
      const th = doc.createElement("th");
      th.textContent = column;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = doc.createElement("tbody");
    for (const row of props.card.rows) {
      const tr = doc.createElement("tr");
      for (const column of columns) {
        const td = doc.createElement("td");
        td.textContent = formatCellValue(row[column]);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    tableWrap.appendChild(table);
    cardEl.appendChild(tableWrap);
  }

  container.appendChild(cardEl);

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}

function parseCardJson(raw: string): { card: CardDescriptor } | { error: string } {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw, (key, value: unknown) => isReservedKey(key) ? undefined : value);
  } catch {
    return { error: "Invalid JSON in card attribute" };
  }

  const parsed = cardDescriptorSchema.safeParse(decoded);
  if (!parsed.success) {
    return { error: "Invalid card descriptor in card attribute" };
  }

  return { card: parsed.data };
}

function createTalvyCardElementClass():
  | (new () => TalvyCardElementInstance)
  | undefined {
  if (typeof HTMLElement === "undefined") {
    return undefined;
  }

  class TalvyCardElementImpl
    extends HTMLElement
    implements TalvyCardElementInstance
  {
    static readonly observedAttributes = [
      "endpoint",
      "entity",
      "transport",
      "card",
    ] as const;

    readonly #root: ShadowRoot;
    readonly #mount: HTMLDivElement;

    #connected = false;
    #loadVersion = 0;
    #bridge: AbortController | null = null;
    #externalClient: TalvyClient | null = null;
    #activeClient: TalvyClient | null = null;
    #controller: CardController | null = null;
    #pendingCard: CardDescriptor | null = null;
    #parseError: string | null = null;
    #lastDispatchedCard: CardDescriptor | null = null;
    #lastDispatchedTelemetry: TalvyTelemetry | null = null;
    #unsubscribeController: (() => void) | null = null;
    #unsubscribeClient: (() => void) | null = null;
    #rendererCleanup: (() => void) | null = null;

    constructor() {
      super();
      this.#root = this.attachShadow({ mode: "open" });

      const styleEl = this.ownerDocument.createElement("style");
      styleEl.textContent = DEFAULT_STYLES;
      this.#root.appendChild(styleEl);

      this.#mount = this.ownerDocument.createElement("div");
      this.#mount.setAttribute("data-talvy-root", "true");
      this.#root.appendChild(this.#mount);
    }

    get endpoint(): string {
      return this.getAttribute("endpoint") ?? DEFAULT_ENDPOINT;
    }

    set endpoint(value: string) {
      this.setAttribute("endpoint", value);
    }

    get entity(): string {
      return (
        this.getAttribute("entity") ??
        this.#controller?.getSnapshot().card.entity ??
        this.#pendingCard?.entity ??
        ""
      );
    }

    set entity(value: string) {
      this.setAttribute("entity", value);
    }

    get client(): TalvyClient | null {
      return this.#externalClient ?? this.#activeClient;
    }

    set client(next: TalvyClient | null) {
      if (next === this.#externalClient) return;
      this.#externalClient = next;
      if (this.#connected) {
        this.#rebindClient();
      } else {
        this.#teardownController();
        this.#activeClient = null;
      }
    }

    get card(): CardDescriptor | null {
      if (this.#controller !== null) {
        return this.#controller.getSnapshot().card;
      }
      return this.#pendingCard;
    }

    set card(next: CardDescriptor | null) {
      this.#parseError = null;
      this.#loadVersion++;
      this.#pendingCard = next;

      if (next === null) {
        this.#teardownController();
        if (this.#connected) {
          this.#render();
        }
        return;
      }

      if (this.#controller !== null) {
        this.#controller.setCard(next);
        return;
      }

      if (this.#connected) {
        this.#mountController(next);
      }
    }

    connectedCallback(): void {
      this.#connected = true;
      this.#ensureClient();

      const attrCard = this.getAttribute("card");
      if (this.#pendingCard === null && this.#controller === null && attrCard !== null) {
        this.#applyCardAttribute(attrCard);
      }

      if (this.#controller === null && this.#pendingCard !== null) {
        this.#mountController(this.#pendingCard);
      } else if (this.#controller !== null) {
        this.#subscribeController();
        this.#render();
      } else {
        this.#render();
        const entityName = this.getAttribute("entity");
        if (entityName !== null && entityName.trim() !== "") {
          void this.#loadInitialEntity(entityName.trim());
        }
      }
    }

    disconnectedCallback(): void {
      this.#connected = false;
      this.#loadVersion++;
      this.#cleanupRenderer();
      if (this.#bridge) {
        this.#bridge.abort();
        this.#bridge = null;
        this.#teardownController();
        this.#activeClient = null;
      }
      this.#unsubscribeController?.();
      this.#unsubscribeController = null;
      this.#unsubscribeClient?.();
      this.#unsubscribeClient = null;
    }

    attributeChangedCallback(
      name: string,
      oldValue: string | null,
      newValue: string | null,
    ): void {
      if (oldValue === newValue) {
        return;
      }

      if (name === "card") {
        if (newValue === null) {
          this.card = null;
        } else {
          this.#applyCardAttribute(newValue);
        }
        return;
      }

      if (name === "endpoint" || name === "transport") {
        if (this.#externalClient === null) {
          if (this.#connected) {
            this.#rebindClient();
          } else {
            this.#teardownController();
            this.#activeClient = null;
          }
        }
        return;
      }

      if (name === "entity") {
        this.#loadVersion++;
        if (
          this.#connected &&
          this.#controller === null &&
          this.#pendingCard === null &&
          newValue !== null &&
          newValue.trim() !== ""
        ) {
          void this.#loadInitialEntity(newValue.trim());
        }
      }
    }

    #transportMode(): TalvyTransportMode {
      return this.getAttribute("transport") === "mcp-app" ? "mcp-app" : "http";
    }

    #applyCardAttribute(raw: string): void {
      const parsed = parseCardJson(raw);
      if ("error" in parsed) {
        this.#loadVersion++;
        this.#parseError = parsed.error;
        this.#pendingCard = null;
        this.#teardownController();
        if (this.#connected) {
          this.#render();
        }
        return;
      }
      this.card = parsed.card;
    }

    #ensureClient(): TalvyClient {
      if (this.#externalClient !== null) {
        if (this.#activeClient !== this.#externalClient) {
          this.#bindClient(this.#externalClient);
        } else if (this.#unsubscribeClient === null) {
          this.#subscribeClient(this.#externalClient);
        }
        return this.#externalClient;
      }

      if (this.#activeClient === null) {
        this.#bridge = this.#transportMode() === "mcp-app" ? new AbortController() : null;
        const created =
          this.#bridge
            ? createTalvyClient({
                endpoint: this.endpoint,
                transport: createMcpAppTransport({ signal: this.#bridge.signal }),
              })
            : createTalvyClient({
                endpoint: this.endpoint,
              });
        this.#bindClient(created);
        return created;
      }

      if (this.#unsubscribeClient === null) {
        this.#subscribeClient(this.#activeClient);
      }

      return this.#activeClient;
    }

    #bindClient(client: TalvyClient): void {
      this.#unsubscribeClient?.();
      this.#unsubscribeClient = null;
      this.#activeClient = client;
      this.#lastDispatchedTelemetry = client.getSnapshot().telemetry;
      this.#subscribeClient(client);
    }

    #subscribeClient(client: TalvyClient): void {
      this.#unsubscribeClient?.();
      this.#unsubscribeClient = client.subscribe(() => {
        const telemetry = client.getSnapshot().telemetry;
        if (telemetry !== this.#lastDispatchedTelemetry) {
          this.#lastDispatchedTelemetry = telemetry;
          this.dispatchEvent(
            new CustomEvent<TalvyTelemetryEventDetail>("talvy-telemetry", {
              detail: { telemetry },
              bubbles: true,
              composed: true,
            }),
          );
        }
      });
    }

    #rebindClient(): void {
      this.#loadVersion++;
      const currentCard = this.card;
      this.#bridge?.abort();
      this.#bridge = null;
      this.#unsubscribeClient?.();
      this.#unsubscribeClient = null;
      this.#activeClient = null;
      this.#ensureClient();

      if (currentCard !== null) {
        this.#mountController(currentCard);
      } else {
        this.#render();
        if (this.entity.trim()) void this.#loadInitialEntity(this.entity.trim());
      }
    }

    #mountController(initialCard: CardDescriptor): void {
      const client = this.#ensureClient();
      this.#teardownController();
      this.#pendingCard = initialCard;
      this.#lastDispatchedCard = initialCard;
      this.#controller = createCardController(client, initialCard);
      this.#subscribeController();
      this.#render();
    }

    #subscribeController(): void {
      if (this.#controller === null) {
        return;
      }
      this.#unsubscribeController?.();
      const controller = this.#controller;
      this.#unsubscribeController = controller.subscribe(() => {
        const snapshot = controller.getSnapshot();
        this.#pendingCard = snapshot.card;
        this.#render();
        if (snapshot.card !== this.#lastDispatchedCard) {
          this.#lastDispatchedCard = snapshot.card;
          this.dispatchEvent(
            new CustomEvent<TalvyCardChangeDetail>("talvy-card-change", {
              detail: { card: snapshot.card },
              bubbles: true,
              composed: true,
            }),
          );
        }
      });
    }

    #teardownController(): void {
      this.#unsubscribeController?.();
      this.#unsubscribeController = null;
      this.#controller = null;
    }

    #cleanupRenderer(): void {
      if (this.#rendererCleanup !== null) {
        const cleanup = this.#rendererCleanup;
        this.#rendererCleanup = null;
        cleanup();
      }
    }

    async #loadInitialEntity(entity: string): Promise<void> {
      const version = ++this.#loadVersion;
      const client = this.#ensureClient();
      try {
        const response = await client.query(entity);
        if (version !== this.#loadVersion) {
          return;
        }
        this.#parseError = null;
        this.#mountController(response.card);
        this.dispatchEvent(
          new CustomEvent<TalvyCardChangeDetail>("talvy-card-change", {
            detail: { card: response.card },
            bubbles: true,
            composed: true,
          }),
        );
      } catch (error) {
        if (version !== this.#loadVersion) {
          return;
        }
        this.#parseError =
          error instanceof Error ? error.message : "Failed to load Talvy card";
        this.#render();
      }
    }

    #render(): void {
      this.#cleanupRenderer();

      if (this.#controller === null) {
        this.#mount.replaceChildren();
        if (this.#parseError !== null) {
          const errorEl = this.ownerDocument.createElement("div");
          errorEl.className = "talvy-error";
          errorEl.setAttribute("role", "alert");
          errorEl.setAttribute("data-talvy-error", "true");
          errorEl.textContent = this.#parseError;
          this.#mount.appendChild(errorEl);
        }
        return;
      }

      const client = this.#ensureClient();
      const controller = this.#controller;
      const snapshot = controller.getSnapshot();
      const props: TalvyCardViewProps = {
        card: snapshot.card,
        busy: snapshot.busy,
        error: snapshot.error,
        patchQuery: (patch) => controller.patchQuery(patch),
        runAction: (action, input) => controller.runAction(action, input),
        confirmAction: (confirmationId) => controller.confirmAction(confirmationId),
        client,
      };

      const customRenderer = getTalvyView(snapshot.card.entity);
      if (customRenderer !== undefined) {
        this.#mount.replaceChildren();
        const cleanup = customRenderer(this.#mount, props);
        this.#rendererCleanup = typeof cleanup === "function" ? cleanup : null;
        return;
      }

      this.#rendererCleanup = renderDefaultCardView(this.#mount, props);
    }
  }

  return TalvyCardElementImpl;
}

export const TalvyCardElement = createTalvyCardElementClass();

export function defineTalvyCardElement(
  tagName = DEFAULT_TAG_NAME,
): CustomElementConstructor | undefined {
  if (
    typeof customElements === "undefined" ||
    TalvyCardElement === undefined
  ) {
    return undefined;
  }

  const existing = customElements.get(tagName);
  if (existing !== undefined) {
    return existing;
  }

  if (tagName === DEFAULT_TAG_NAME) {
    customElements.define(tagName, TalvyCardElement);
    return TalvyCardElement;
  }

  class CustomTalvyCardElement extends TalvyCardElement {}
  customElements.define(tagName, CustomTalvyCardElement);
  return CustomTalvyCardElement;
}

if (typeof customElements !== "undefined") {
  defineTalvyCardElement(DEFAULT_TAG_NAME);
}
