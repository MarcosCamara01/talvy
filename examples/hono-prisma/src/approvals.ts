import { toErrorResponse, validateOrigin } from "@talvy/core/http";
import type {
  CardDescriptor,
  PendingConfirmationRecord,
  TalvyContext,
  TalvyRuntime,
} from "@talvy/core";
import { Hono } from "hono";

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderApprovalHtml(options: {
  readonly title: string;
  readonly heading: string;
  readonly entity: string;
  readonly card?: CardDescriptor;
  readonly statusMessage?: string;
}): string {
  const cardAttr =
    options.card !== undefined
      ? ` card="${escapeHtml(JSON.stringify(options.card))}"`
      : "";
  const pending = options.card?.pendingConfirmation;
  const refusal = pending
    ? `<form method="post" action="/approvals/${encodeURIComponent(pending.confirmationId)}/approve">
        <button type="submit">Approve</button>
      </form><form method="post" action="/approvals/${encodeURIComponent(pending.confirmationId)}/refuse">
        <button type="submit">Refuse</button>
      </form>`
    : "";
  const statusBanner =
    options.statusMessage !== undefined
      ? `<p class="status">${escapeHtml(options.statusMessage)}</p>`
      : "";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="referrer" content="same-origin" />
    <title>${escapeHtml(options.title)}</title>
    <style>
      body {
        margin: 0;
        padding: 32px 20px;
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        background: #f8fafc;
        color: #0f172a;
      }
      main {
        max-width: 820px;
        margin: 0 auto;
        display: grid;
        gap: 16px;
      }
      h1 {
        margin: 0;
        font-size: 20px;
      }
      .status {
        margin: 0;
        padding: 10px 14px;
        border-radius: 8px;
        background: #e2e8f0;
        font-size: 13px;
      }
    </style>
    <script type="module" src="/assets/talvy-client.js"></script>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(options.heading)}</h1>
      ${statusBanner}
      <talvy-card endpoint="/api/talvy" entity="${escapeHtml(options.entity)}"${cardAttr}></talvy-card>
      ${refusal}
    </main>
  </body>
</html>`;
}

async function buildConfirmationCard(
  runtime: TalvyRuntime<TalvyContext>,
  ctx: TalvyContext,
  record: PendingConfirmationRecord,
): Promise<CardDescriptor | null> {
  const { card } = await runtime.query(
    ctx,
    record.entity,
    { where: { id: { in: record.ids } }, limit: record.ids.length },
    { actor: "human", recordUiEvent: false },
  );
  if (card.rows.length !== record.ids.length) return null;

  return {
    ...card,
    ...(record.status === "pending" && record.expiresAt > Date.now()
      ? {
          pendingConfirmation: {
            confirmationId: record.confirmationId,
            entity: record.entity,
            action: record.action,
            summary: record.summary,
            ids: record.ids,
            total: card.rows.length,
            expiresAt: new Date(record.expiresAt).toISOString(),
          },
        }
      : {}),
  };
}

export interface ApprovalsRouterConfig {
  readonly runtime: TalvyRuntime<TalvyContext>;
  readonly getContext: (req: Request) => Promise<TalvyContext | null> | TalvyContext | null;
}

export function createApprovalsRouter(config: ApprovalsRouterConfig): Hono {
  const approvals = new Hono();

  approvals.use("*", async (c, next) => {
    await next();
    c.header("content-security-policy", "frame-ancestors 'none'");
    c.header("x-frame-options", "DENY");
    c.header("cache-control", "no-store");
    c.header("x-content-type-options", "nosniff");
  });

  approvals.get("/", async (c) => {
    const confirmationId = c.req.query("confirmationId")?.trim();
    if (confirmationId === undefined || confirmationId.length === 0) {
      return c.html(
        renderApprovalHtml({
          title: "Billing Approvals",
          heading: "Billing Approvals",
          entity: "invoices",
          statusMessage:
            "Select an approval link from your agent or review workspace invoices below.",
        }),
      );
    }

    const ctx = await config.getContext(c.req.raw);
    if (ctx === null) {
      return c.text("Authentication required", 401);
    }

    const record = await config.runtime.store.getConfirmation(ctx, confirmationId);
    if (record === null) {
      return c.text("Approval request not found", 404);
    }

    const card = await buildConfirmationCard(config.runtime, ctx, record);
    if (!card) return c.text("The requested rows are no longer available.", 409);
    return c.html(
      renderApprovalHtml({
        title: `Approve ${record.action}`,
        heading: "Review Pending Action",
        entity: record.entity,
        card,
        ...(record.status !== "pending"
          ? { statusMessage: `This confirmation is already ${record.status}.` }
          : {}),
      }),
    );
  });

  approvals.get("/:id", async (c) => {
    const ctx = await config.getContext(c.req.raw);
    if (ctx === null) {
      return c.text("Authentication required", 401);
    }

    const confirmationId = c.req.param("id");
    const record = await config.runtime.store.getConfirmation(ctx, confirmationId);
    if (record === null) {
      return c.text("Approval request not found", 404);
    }

    const card = await buildConfirmationCard(config.runtime, ctx, record);
    if (!card) return c.text("The requested rows are no longer available.", 409);
    return c.html(
      renderApprovalHtml({
        title: `Approve ${record.action}`,
        heading: "Review Pending Action",
        entity: record.entity,
        card,
        ...(record.status !== "pending"
          ? { statusMessage: `This confirmation is already ${record.status}.` }
          : {}),
      }),
    );
  });

  approvals.post("/:id/:decision", async (c) => {
    const ctx = await config.getContext(c.req.raw);
    if (!ctx) return c.text("Authentication required", 401);
    if (!validateOrigin(c.req.raw, undefined, { requireOrigin: true })) {
      return c.text("A matching origin is required.", 403);
    }
    try {
      if (c.req.param("decision") === "approve") {
        return c.json({ result: await config.runtime.confirmAction(ctx, c.req.param("id")) });
      }
      if (c.req.param("decision") !== "refuse") return c.notFound();
      const report = await config.runtime.cancelConfirmation(ctx, c.req.param("id"));
      return c.text(report.note);
    } catch (error) {
      return toErrorResponse(error);
    }
  });

  return approvals;
}
