"use client";

import { useChat } from "@ai-sdk/react";
import { TalvyMessageCards } from "@talvy/ai-sdk/client";
import { TalvyProvider, useTalvy } from "@talvy/react";
import { DefaultChatTransport, type UIMessage } from "ai";
import {
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type ReactElement,
} from "react";
import { z } from "zod";
import { cartView } from "./CartCard";
import { productView } from "./ProductGridCard";
import { VanillaCardDemo } from "./VanillaCardDemo";

type ActiveTab = "chat" | "web-component";

const sessionResponseSchema = z.object({
  authenticated: z.boolean(),
  userId: z.string().optional(),
  sessionId: z.string().optional(),
});

const STORE_VIEWS = [productView, cartView] as const;

const QUICK_PROMPTS = [
  { id: "browse", text: "Browse catalog" },
  { id: "add-selected", text: "Add these to cart" },
  { id: "cart", text: "What is in my cart?" },
  { id: "checkout", text: "Checkout my cart" },
  { id: "orders", text: "Show my orders" },
] as const;

function readCountField(
  liveState: Readonly<Record<string, unknown>> | null,
  field: string,
): number {
  if (liveState === null) {
    return 0;
  }
  const value = liveState[field];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readStringField(
  liveState: Readonly<Record<string, unknown>> | null,
  field: string,
): string | null {
  if (liveState === null) {
    return null;
  }
  const value = liveState[field];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function extractMessageText(message: UIMessage): string {
  const parts: string[] = [];
  for (const part of message.parts) {
    if (part.type === "text") {
      parts.push(part.text);
    }
  }
  return parts.join("").trim();
}

function StoreWorkspace(): ReactElement {
  const { client, telemetry, liveState, recordLlmTurn } = useTalvy();
  const [activeTab, setActiveTab] = useState<ActiveTab>("chat");
  const [sessionReady, setSessionReady] = useState(false);
  const [sessionUserId, setSessionUserId] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [inputValue, setInputValue] = useState("");
  const [isSavingSelection, setIsSavingSelection] = useState(false);

  useEffect(() => {
    let cancelled = false;

    async function bootstrapSession(): Promise<void> {
      try {
        const getRes = await fetch("/api/session", {
          method: "GET",
          credentials: "same-origin",
        });
        const getJson: unknown = await getRes.json();
        const getParsed = sessionResponseSchema.safeParse(getJson);

        let userId: string | null =
          getParsed.success && getParsed.data.authenticated
            ? (getParsed.data.userId ?? null)
            : null;

        if (!getParsed.success || !getParsed.data.authenticated) {
          const postRes = await fetch("/api/session", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          });
          if (!postRes.ok) {
            throw new Error(`Session bootstrap failed with HTTP ${postRes.status}`);
          }
          const postJson: unknown = await postRes.json();
          const postParsed = sessionResponseSchema.safeParse(postJson);
          userId = postParsed.success ? (postParsed.data.userId ?? null) : null;
        }

        await client.getState();

        if (!cancelled) {
          setSessionUserId(userId);
          setSessionReady(true);
        }
      } catch (err) {
        if (!cancelled) {
          setSessionError(
            err instanceof Error ? err.message : "Failed to initialize session",
          );
        }
      }
    }

    void bootstrapSession();
    return () => {
      cancelled = true;
    };
  }, [client]);

  const transport = useMemo(
    () =>
      new DefaultChatTransport({
        api: "/api/chat",
      }),
    [],
  );

  const { messages, sendMessage, status, error: chatError } = useChat({
    transport,
    onFinish: () => {
      recordLlmTurn({ inferences: 1 });
      void client.getState().catch(() => {
        // Keep current live state if background refresh fails.
      });
    },
  });

  const isBusy = isSavingSelection || status === "submitted" || status === "streaming";
  const cartCount = readCountField(liveState, "cartCount");
  const orderCount = readCountField(liveState, "orderCount");
  const displayUserId = readStringField(liveState, "userId") ?? sessionUserId;

  const submitPrompt = async (text: string): Promise<void> => {
    const trimmed = text.trim();
    if (!sessionReady || isBusy || trimmed.length === 0) {
      return;
    }
    // The server adds the selection to the message, so it has to be stored first.
    setIsSavingSelection(true);
    await client.flushUiState();
    setIsSavingSelection(false);
    await sendMessage({ text: trimmed });
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const trimmed = inputValue.trim();
    if (trimmed.length === 0) {
      return;
    }
    setInputValue("");
    void submitPrompt(trimmed);
  };

  return (
    <div className="store-page">
      <header className="store-header">
        <div className="store-header-inner">
          <div className="store-brand">
            <h1 className="store-title">Talvy Hardware Store</h1>
            <p className="store-subtitle">
              Interactive agent cards with zero-inference UI queries and confirmed checkout
            </p>
          </div>

          <div className="telemetry-hud" aria-label="Telemetry HUD">
            <span className="hud-pill">
              LLM turns:{" "}
              <strong data-testid="telemetry-llm">
                {telemetry.llmInferences}
              </strong>
            </span>
            <span className="hud-pill hud-pill-accent">
              Zero-LLM actions:{" "}
              <strong data-testid="telemetry-zero">
                {telemetry.zeroInferenceActions}
              </strong>
            </span>
            <span className="hud-pill">
              SQL queries:{" "}
              <strong data-testid="telemetry-sql">{telemetry.sqlQueries}</strong>
            </span>
            <span className="hud-pill">
              Cart:{" "}
              <strong data-testid="live-cart-count">{cartCount}</strong>
            </span>
            <span className="hud-pill">
              Orders:{" "}
              <strong data-testid="live-order-count">{orderCount}</strong>
            </span>
          </div>
        </div>
      </header>

      <main className="store-main">
        <div className="tab-bar">
          <div className="tab-buttons" role="tablist" aria-label="Store views">
            <button
              type="button"
              role="tab"
              className="tab-btn"
              data-testid="tab-chat"
              data-active={activeTab === "chat" ? "true" : "false"}
              aria-selected={activeTab === "chat"}
              onClick={() => {
                setActiveTab("chat");
              }}
            >
              Agent Chat
            </button>
            <button
              type="button"
              role="tab"
              className="tab-btn"
              data-testid="tab-web-component"
              data-active={activeTab === "web-component" ? "true" : "false"}
              aria-selected={activeTab === "web-component"}
              onClick={() => {
                setActiveTab("web-component");
              }}
            >
              Web Component (&lt;talvy-card&gt;)
            </button>
          </div>

          <div className="session-badge" data-testid="session-status">
            {sessionReady && displayUserId !== null
              ? `Signed in as ${displayUserId}`
              : sessionError !== null
                ? "Session error"
                : "Initializing session..."}
          </div>
        </div>

        {sessionError !== null ? (
          <div className="banner banner-danger" role="alert">
            {sessionError}
          </div>
        ) : null}

        {activeTab === "chat" ? (
          <section className="chat-panel" data-testid="chat-panel">
            <div className="quick-prompts">
              {QUICK_PROMPTS.map((prompt) => (
                <button
                  key={prompt.id}
                  type="button"
                  className="chip-btn"
                  data-testid={`quick-prompt-${prompt.id}`}
                  disabled={!sessionReady || isBusy}
                  onClick={() => {
                    void submitPrompt(prompt.text);
                  }}
                >
                  {prompt.text}
                </button>
              ))}
            </div>

            {chatError !== undefined ? (
              <div className="banner banner-danger" role="alert">
                {chatError.message}
              </div>
            ) : null}

            <div className="message-list" data-testid="chat-messages">
              {messages.length === 0 ? (
                <div className="empty-chat">
                  Start with a quick prompt above or ask the store assistant to
                  browse keyboards, inspect your cart, or prepare checkout.
                </div>
              ) : (
                messages.map((message) => {
                  const text = extractMessageText(message);
                  return (
                    <article
                      key={message.id}
                      className="chat-message"
                      data-testid={`chat-message-${message.role}`}
                    >
                      {text.length > 0 ? (
                        <div className="chat-bubble" data-role={message.role}>
                          <span className="chat-bubble-role">
                            {message.role === "user" ? "You" : "Assistant"}
                          </span>
                          <p>{text}</p>
                        </div>
                      ) : null}
                      {message.role === "assistant" ? (
                        <TalvyMessageCards
                          message={message}
                          className="chat-cards-stack"
                        />
                      ) : null}
                    </article>
                  );
                })
              )}
            </div>

            <form className="chat-composer" onSubmit={handleFormSubmit}>
              <input
                type="text"
                className="chat-input"
                data-testid="chat-input"
                placeholder="Ask about products, your cart, checkout, or orders..."
                value={inputValue}
                disabled={!sessionReady || isBusy}
                onChange={(event) => {
                  setInputValue(event.target.value);
                }}
              />
              <button
                type="submit"
                className="btn btn-primary"
                data-testid="chat-send-btn"
                disabled={!sessionReady || isBusy || inputValue.trim().length === 0}
              >
                {isBusy ? "Sending..." : "Send"}
              </button>
            </form>
          </section>
        ) : sessionReady ? (
          <VanillaCardDemo />
        ) : (
          <div className="empty-chat">Initializing signed session...</div>
        )}
      </main>
    </div>
  );
}

export function StoreShell(): ReactElement {
  return (
    <TalvyProvider endpoint="/api/talvy" views={STORE_VIEWS}>
      <StoreWorkspace />
    </TalvyProvider>
  );
}
