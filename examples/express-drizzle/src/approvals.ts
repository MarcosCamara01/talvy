import type {
  CardDescriptor,
  PendingConfirmationRecord,
  TalvyContext,
  TalvyRuntime,
} from "@talvy/core";
import { Router, type Request as ExpressRequest } from "express";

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
    </main>
  </body>
</html>`;
}

async function buildConfirmationCard(
  runtime: TalvyRuntime<TalvyContext>,
  ctx: TalvyContext,
  record: PendingConfirmationRecord,
): Promise<CardDescriptor> {
  const queried = await runtime.query(
    ctx,
    record.entity,
    {},
    { actor: "human", recordUiEvent: false },
  );
  const idSet = new Set(record.ids.map((id) => String(id)));
  const matchedRows = queried.card.rows.filter((row) => idSet.has(String(row["id"])));
  const rows = matchedRows.length > 0 ? matchedRows : queried.card.rows;

  return {
    kind: "talvy_card",
    entity: record.entity,
    query: queried.card.query,
    rows,
    ids: record.ids,
    total: rows.length,
    aggregate: { kind: "count" },
    count: rows.length,
    ...(record.status === "pending"
      ? {
          pendingConfirmation: {
            confirmationId: record.confirmationId,
            entity: record.entity,
            action: record.action,
            summary: record.summary,
            ids: record.ids,
            total: rows.length,
            expiresAt: new Date(record.expiresAt).toISOString(),
          },
        }
      : {}),
  };
}

export interface ExpressApprovalsConfig {
  readonly runtime: TalvyRuntime<TalvyContext>;
  readonly getContext: (req: ExpressRequest) => TalvyContext | null;
}

export function createApprovalsRouter(config: ExpressApprovalsConfig): Router {
  const router = Router();

  router.get("/", async (req, res, next) => {
    try {
      const rawConfirmationId = req.query["confirmationId"];
      const confirmationId =
        typeof rawConfirmationId === "string" ? rawConfirmationId.trim() : "";

      if (confirmationId.length === 0) {
        res.type("text/html; charset=utf-8").send(
          renderApprovalHtml({
            title: "Operations Approvals",
            heading: "Operations Approvals",
            entity: "accounts",
            statusMessage:
              "Open an approval link from your agent or review organization accounts below.",
          }),
        );
        return;
      }

      const ctx = config.getContext(req);
      if (ctx === null) {
        res.status(401).type("text/plain").send("Authentication required");
        return;
      }

      const record = await config.runtime.store.getConfirmation(ctx, confirmationId);
      if (record === null) {
        res.status(404).type("text/plain").send("Approval request not found");
        return;
      }

      const card = await buildConfirmationCard(config.runtime, ctx, record);
      res.type("text/html; charset=utf-8").send(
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
    } catch (error) {
      next(error);
    }
  });

  router.get("/:id", async (req, res, next) => {
    try {
      const ctx = config.getContext(req);
      if (ctx === null) {
        res.status(401).type("text/plain").send("Authentication required");
        return;
      }

      const confirmationId = req.params["id"];
      if (typeof confirmationId !== "string" || confirmationId.length === 0) {
        res.status(404).type("text/plain").send("Approval request not found");
        return;
      }

      const record = await config.runtime.store.getConfirmation(ctx, confirmationId);
      if (record === null) {
        res.status(404).type("text/plain").send("Approval request not found");
        return;
      }

      const card = await buildConfirmationCard(config.runtime, ctx, record);
      res.type("text/html; charset=utf-8").send(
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
    } catch (error) {
      next(error);
    }
  });

  return router;
}
