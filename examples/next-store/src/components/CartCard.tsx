"use client";

import { approveCheckout } from "../talvy/approve";
import { useTalvy, defineEntityView, type EntityViewProps } from "@talvy/react";
import { useState, type ReactElement } from "react";
import { z } from "zod";

const cartItemRowSchema = z.object({
  id: z.string(),
  productId: z.number().int(),
  productName: z.string(),
  unitPriceUsd: z.number(),
  quantity: z.number().int(),
});

const checkoutOrderDataSchema = z.object({
  orderId: z.string(),
  totalCents: z.number().int(),
  itemCount: z.number().int(),
  status: z.string(),
});

type CartItemRow = z.infer<typeof cartItemRowSchema>;

interface OrderReceiptState {
  readonly receiptId: string;
  readonly orderId: string | null;
  readonly totalCents: number | null;
  readonly itemCount: number | null;
}

function formatUsd(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

function formatPrice(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function parseCartItems(rows: readonly Record<string, unknown>[]): readonly CartItemRow[] {
  const parsed: CartItemRow[] = [];
  for (const row of rows) {
    const result = cartItemRowSchema.safeParse(row);
    if (result.success) {
      parsed.push(result.data);
    }
  }
  return parsed;
}

export function CartCard({
  card,
  busy,
  error,
  runAction,
  patchQuery,
}: EntityViewProps): ReactElement {
  const { client } = useTalvy();
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [approving, setApproving] = useState(false);
  const [receipt, setReceipt] = useState<OrderReceiptState | null>(null);

  const rows = parseCartItems(card.rows);
  let subtotalCents = 0;
  let totalItems = 0;
  for (const row of rows) {
    subtotalCents += Math.round(row.unitPriceUsd * 100) * row.quantity;
    totalItems += row.quantity;
  }

  const handleSetQuantity = (id: string, nextQuantity: number): void => {
    void runAction("setQuantity", {
      ids: [id],
      params: { quantity: nextQuantity },
    }).catch(() => {
      // Card controller surfaces errors in `error`.
    });
  };

  const handleRemove = (id: string): void => {
    void runAction("remove", { ids: [id] }).catch(() => {
      // Card controller surfaces errors in `error`.
    });
  };

  const handleCheckout = (): void => {
    void runAction("checkout", { ids: card.ids }).catch(() => {
      // Card controller surfaces errors in `error`.
    });
  };

  const handleConfirm = async (confirmationId: string): Promise<void> => {
    setApproving(true);
    setApprovalError(null);
    try {
      const result = await approveCheckout(confirmationId);
      if (result.status === "executed") {
        const parsedOrder = checkoutOrderDataSchema.safeParse(result.data);
        setReceipt({
          receiptId: result.receiptId,
          orderId: parsedOrder.success ? parsedOrder.data.orderId : null,
          totalCents: parsedOrder.success ? parsedOrder.data.totalCents : null,
          itemCount: parsedOrder.success ? parsedOrder.data.itemCount : null,
        });
      } else {
        setApprovalError("The order could not be confirmed. Check your orders before trying again.");
      }
      await Promise.allSettled([client.getState(), patchQuery({})]);
    } catch {
      setApprovalError("Check your order history before trying again.");
    } finally {
      setApproving(false);
    }
  };

  const pending = card.pendingConfirmation;

  return (
    <section className="entity-card" data-testid="cart-card">
      <header className="entity-card-header">
        <h3 className="entity-card-title">Shopping Cart</h3>
        <div className="entity-card-meta">
          <span data-testid="cart-item-count">
            {totalItems} {totalItems === 1 ? "item" : "items"}
          </span>
          {busy ? <span>Updating...</span> : null}
        </div>
      </header>

      {approvalError && <p role="alert">{approvalError}</p>}
      {error !== null ? (
        <div className="banner banner-danger" role="alert">
          {error}
        </div>
      ) : null}

      {pending !== undefined ? (
        <div className="banner banner-amber" data-testid="confirmation-banner">
          <div>
            <strong>Confirmation required:</strong> {pending.summary}
            <span className="banner-meta">
              Confirmation ID:{" "}
              <code data-testid="confirmation-id">{pending.confirmationId}</code>
            </span>
          </div>
          <button
            type="button"
            className="btn btn-confirm"
            data-testid="confirm-order-btn"
            disabled={busy || approving}
            onClick={() => {
              void handleConfirm(pending.confirmationId);
            }}
          >
            Confirm order
          </button>
        </div>
      ) : null}

      {receipt !== null ? (
        <div className="banner banner-emerald" data-testid="order-receipt">
          <div>
            <strong>Order confirmed!</strong>{" "}
            {receipt.orderId !== null ? `Order ${receipt.orderId}` : "Checkout complete"}
            {receipt.itemCount !== null && receipt.totalCents !== null
              ? ` · ${receipt.itemCount} item(s) · ${formatPrice(receipt.totalCents)}`
              : ""}
            <span className="banner-meta">Receipt: {receipt.receiptId}</span>
          </div>
        </div>
      ) : null}

      {rows.length === 0 ? (
        <p className="empty-state" data-testid="cart-empty">
          Your shopping cart is empty.
        </p>
      ) : (
        <div>
          {rows.map((row) => (
            <div
              key={row.id}
              className="cart-row"
              data-testid={`cart-row-${row.id}`}
            >
              <div>
                <div className="product-name">{row.productName}</div>
                <div className="product-sub">
                  {formatUsd(row.unitPriceUsd)} each
                </div>
              </div>

              <div className="qty-controls">
                <button
                  type="button"
                  className="btn btn-sm"
                  data-testid={`cart-dec-${row.id}`}
                  aria-label={`Decrease quantity for ${row.productName}`}
                  disabled={busy || row.quantity <= 1}
                  onClick={() => {
                    handleSetQuantity(row.id, row.quantity - 1);
                  }}
                >
                  -
                </button>
                <span data-testid={`cart-qty-${row.id}`}>{row.quantity}</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  data-testid={`cart-inc-${row.id}`}
                  aria-label={`Increase quantity for ${row.productName}`}
                  disabled={busy || row.quantity >= 20}
                  onClick={() => {
                    handleSetQuantity(row.id, row.quantity + 1);
                  }}
                >
                  +
                </button>
              </div>

              <div className="product-price">
                {formatUsd(row.unitPriceUsd * row.quantity)}
              </div>

              <button
                type="button"
                className="btn btn-sm btn-danger"
                data-testid={`cart-remove-${row.id}`}
                disabled={busy}
                onClick={() => {
                  handleRemove(row.id);
                }}
              >
                Remove
              </button>
            </div>
          ))}
        </div>
      )}

      <footer className="cart-footer">
        <div className="cart-subtotal" data-testid="cart-subtotal">
          Subtotal: {formatPrice(subtotalCents)}
        </div>
        <button
          type="button"
          className="btn btn-primary"
          data-testid="cart-checkout-btn"
          disabled={busy || card.ids.length === 0 || pending !== undefined}
          onClick={handleCheckout}
        >
          Checkout
        </button>
      </footer>
    </section>
  );
}

export const cartView = defineEntityView("cartItems", CartCard);
