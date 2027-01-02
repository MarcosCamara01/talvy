import { ROW_ACTIONS_KEY } from "@talvy/core";

export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app" as const;

export interface McpAppResourceConfig {
  readonly entityName: string;
  readonly title?: string;
  readonly endpoint?: string;
}

export function entityResourceUri(entityName: string): string {
  return `ui://talvy/entity/${entityName}`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function serializeForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function normalizeEndpoint(endpoint: string | undefined): string | null {
  if (endpoint === undefined) {
    return null;
  }
  const trimmed = endpoint.trim();
  if (trimmed === "") {
    return null;
  }
  return trimmed === "/" ? "" : trimmed.replace(/\/+$/, "");
}

export function renderMcpAppHtml(config: McpAppResourceConfig): string {
  const title = config.title ?? config.entityName;
  const endpoint = normalizeEndpoint(config.endpoint);
  const escapedTitle = escapeHtml(title);
  const escapedEntity = escapeHtml(config.entityName);
  const endpointAttr =
    endpoint !== null ? ` endpoint="${escapeHtml(endpoint)}"` : "";

  const serializedConfig = serializeForScript({
    entityName: config.entityName,
    title,
    endpoint,
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapedTitle}</title>
  <style>
    :root {
      color-scheme: light;
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * {
      box-sizing: border-box;
    }
    body {
      margin: 0;
      padding: 12px;
      background: #f9fafb;
      color: #111827;
    }
    talvy-card {
      display: block;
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
    .talvy-btn {
      padding: 5px 10px;
      border: 1px solid #d1d5db;
      border-radius: 6px;
      background: #ffffff;
      color: #111827;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .talvy-btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .talvy-error {
      padding: 10px 16px;
      background: #fef2f2;
      color: #b91c1c;
      font-size: 13px;
      border-bottom: 1px solid #fecaca;
    }
    .talvy-status {
      padding: 10px 16px;
      background: #ecfdf5;
      color: #065f46;
      font-size: 13px;
      border-bottom: 1px solid #a7f3d0;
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
      vertical-align: top;
    }
    .talvy-table th {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: #6b7280;
      background: #ffffff;
    }
    .talvy-empty {
      margin: 0;
      padding: 16px;
      font-size: 13px;
      color: #6b7280;
    }
  </style>
</head>
<body>
  <talvy-card id="talvy-root" entity="${escapedEntity}"${endpointAttr}></talvy-card>
  <script>
    (function () {
      "use strict";
      var CONFIG = ${serializedConfig};
      var RPC_TIMEOUT_MS = 15000;
      var pendingRequests = new Map();
      var requestSeq = 0;
      var host = document.defaultView.parent;
      var hostOrigin = host === document.defaultView ? location.origin : null;
      if (!hostOrigin && document.referrer) {
        try {
          var referrerOrigin = new URL(document.referrer).origin;
          if (referrerOrigin !== "null") hostOrigin = referrerOrigin;
        } catch (_err) {
          // Ignore malformed referrer strings; hostOrigin can still be pinned on the first card.
        }
      }

      function isRecord(value) {
        return typeof value === "object" && value !== null && !Array.isArray(value);
      }

      function isCardDescriptor(value) {
        return (
          isRecord(value) &&
          value.kind === "talvy_card" &&
          typeof value.entity === "string" &&
          Array.isArray(value.rows)
        );
      }

      function formatValue(value) {
        if (value === null || value === undefined) {
          return "";
        }
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          return String(value);
        }
        try {
          return JSON.stringify(value);
        } catch (_err) {
          return String(value);
        }
      }

      function collectColumns(rows) {
        var seen = new Set([${serializeForScript(ROW_ACTIONS_KEY)}]);
        var columns = [];
        for (var i = 0; i < rows.length; i += 1) {
          var row = rows[i];
          if (!isRecord(row)) {
            continue;
          }
          var keys = Object.keys(row);
          for (var j = 0; j < keys.length; j += 1) {
            var key = keys[j];
            if (!seen.has(key)) {
              seen.add(key);
              columns.push(key);
            }
          }
        }
        return columns;
      }

      function formatAggregate(card) {
        if (card.total === null || card.total === undefined) {
          return "";
        }
        if (isRecord(card.aggregate) && typeof card.aggregate.kind === "string") {
          var field = typeof card.aggregate.field === "string" ? "(" + card.aggregate.field + ")" : "";
          return card.aggregate.kind + field + ": " + String(card.total);
        }
        return "total: " + String(card.total);
      }

      function extractCardFromPayload(payload) {
        if (!isRecord(payload)) {
          return null;
        }
        if (isCardDescriptor(payload)) {
          return payload;
        }
        if (isRecord(payload._meta)) {
          if (isCardDescriptor(payload._meta.talvyCard)) {
            return payload._meta.talvyCard;
          }
          if (isCardDescriptor(payload._meta._talvyCard)) {
            return payload._meta._talvyCard;
          }
        }
        if (isCardDescriptor(payload._talvyCard)) {
          return payload._talvyCard;
        }
        if (isCardDescriptor(payload.card)) {
          return payload.card;
        }
        if (isRecord(payload.structuredContent)) {
          var fromStructured = extractCardFromPayload(payload.structuredContent);
          if (fromStructured !== null) {
            return fromStructured;
          }
        }
        if (Array.isArray(payload.content)) {
          for (var i = 0; i < payload.content.length; i += 1) {
            var item = payload.content[i];
            if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
              try {
                var parsed = JSON.parse(item.text);
                var fromText = extractCardFromPayload(parsed);
                if (fromText !== null) {
                  return fromText;
                }
              } catch (_err) {
                // Ignore non-JSON text content blocks.
              }
            }
          }
        }
        return null;
      }

      function routeForMethod(method) {
        if (method === "talvy/query") {
          return "query";
        }
        if (method === "talvy/action") {
          return "action";
        }
        throw new Error("Unsupported Talvy method: " + String(method));
      }

      function rpcError(message, data) {
        if (isRecord(data) && data.code === "INTERNAL_ERROR" && data.committed === true &&
            typeof data.receiptId === "string" && data.receiptId.length > 0) {
          var error = new Error("The write committed. Do not retry. Check receipt " + data.receiptId + ".");
          error.committed = true;
          return error;
        }
        return new Error(message);
      }

      function parseResponseBody(response) {
        var contentType =
          response && response.headers && typeof response.headers.get === "function"
            ? String(response.headers.get("content-type") || "")
            : "";
        var expectsJson = contentType === "" || /\\bjson\\b/i.test(contentType);

        if (typeof response.text === "function") {
          return response.text().then(function (text) {
            if (!text || !expectsJson) {
              return { ok: false, body: null };
            }
            try {
              return { ok: true, body: JSON.parse(text) };
            } catch (_err) {
              return { ok: false, body: null };
            }
          }, function () {
            return { ok: false, body: null };
          });
        }

        if (typeof response.json === "function" && expectsJson) {
          return response.json().then(function (body) {
            return { ok: true, body: body };
          }, function () {
            return { ok: false, body: null };
          });
        }

        return Promise.resolve({ ok: false, body: null });
      }

      function callViaHttp(endpoint, method, params) {
        var route = routeForMethod(method);
        var url = endpoint + "/" + route;
        return fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json"
          },
          credentials: "same-origin",
          body: JSON.stringify(params)
        }).then(function (response) {
          return parseResponseBody(response).then(function (parsed) {
            if (!response.ok) {
              var message =
                parsed.ok && isRecord(parsed.body) && isRecord(parsed.body.error) && typeof parsed.body.error.message === "string"
                  ? parsed.body.error.message
                  : "Request failed with status " + String(response.status);
              throw rpcError(message, parsed.ok && isRecord(parsed.body) ? parsed.body.error : null);
            }
            if (!parsed.ok) {
              throw new Error("Unexpected non-JSON response (status " + String(response.status) + ")");
            }
            return parsed.body;
          });
        });
      }

      function callViaPostMessage(method, params) {
        return new Promise(function (resolve, reject) {
          if (!hostOrigin || hostOrigin === "null") {
            reject(new Error("Missing MCP host origin"));
            return;
          }
          requestSeq += 1;
          var id = "talvy-app-" + String(requestSeq) + "-" + String(Date.now());
          var timer = setTimeout(function () {
            pendingRequests.delete(id);
            reject(new Error("Request " + method + " timed out"));
          }, RPC_TIMEOUT_MS);

          pendingRequests.set(id, {
            resolve: resolve,
            reject: reject,
            timer: timer
          });

          try {
            host.postMessage(
              {
                jsonrpc: "2.0",
                id: id,
                method: method,
                params: params
              },
              hostOrigin
            );
          } catch (error) {
            pendingRequests.delete(id);
            clearTimeout(timer);
            reject(error);
          }
        });
      }

      function invokeTalvy(method, params) {
        if (CONFIG.endpoint !== null) {
          return callViaHttp(CONFIG.endpoint, method, params);
        }
        return callViaPostMessage(method, params);
      }

      class TalvyMcpCardElement extends HTMLElement {
        constructor() {
          super();
          this._version = 0;
          this._card = null;
          this._busy = false;
          this._error = null;
          this._status = null;
          this._writeWarning = false;
          this._pendingConfirmation = null;
        }

        connectedCallback() {
          this.render();
        }

        get card() {
          return this._card;
        }

        set card(nextCard) {
          this._version += 1;
          this._busy = false;
          this._card = isCardDescriptor(nextCard) ? nextCard : null;
          this._status = null;
          this._pendingConfirmation = null;
          // Only the person can dismiss this warning, by starting something else.
          if (!this._writeWarning) {
            this._error = null;
          }
          this.render();
        }

        query(params) {
          var self = this;
          var entity = (this._card && this._card.entity) || CONFIG.entityName;
          var payload = { entity: entity };
          if (isRecord(params)) {
            payload.params = params;
          }
          return this._runRpc("talvy/query", payload, function (response) {
            var nextCard = extractCardFromPayload(response);
            if (nextCard !== null) {
              self._card = nextCard;
            }
            self._status = null;
          });
        }

        act(input) {
          var self = this;
          var entity = (isRecord(input) && typeof input.entity === "string" && input.entity) || CONFIG.entityName;
          var payload = Object.assign({ entity: entity }, isRecord(input) ? input : {});
          return this._runRpc("talvy/action", payload, function (response) {
            self._applyActionResponse(response);
          });
        }

        _applyActionResponse(response) {
          var nextCard = extractCardFromPayload(response);
          if (nextCard !== null) {
            this._card = nextCard;
          }
          var actionResult = isRecord(response)
            ? (isRecord(response.result) ? response.result : (typeof response.status === "string" ? response : null))
            : null;
          if (actionResult !== null) {
            var status = actionResult.status;
            if (status === "executed") {
              this._status = "Action executed (" + String(actionResult.action || "done") + ").";
              this._pendingConfirmation = null;
            } else if (status === "outcome_unknown") {
              this._error = String(actionResult.reason);
              this._writeWarning = true;
              this._pendingConfirmation = null;
            } else if (status === "guard_rejected") {
              this._error = String(actionResult.reason || "Action was rejected by guard.");
            } else if (status === "no_match") {
              this._error = String(actionResult.reason || "No matching record found.");
            } else if (status === "ambiguous_match") {
              this._error = String(actionResult.reason || "Multiple matching records found.");
            } else if (status === "awaiting_human_confirmation") {
              this._pendingConfirmation = isRecord(actionResult.confirmation)
                ? actionResult.confirmation
                : { summary: "Confirmation required." };
            }
            if ((status === "executed" || status === "outcome_unknown") && this._card && this._card.pendingConfirmation) {
              this._card = Object.assign({}, this._card, { pendingConfirmation: undefined });
            }
          }
        }

        _runRpc(method, params, onSuccess) {
          var self = this;
          var version = ++this._version;
          this._busy = true;
          this._error = null;
          this._status = null;
          this._writeWarning = false;
          this._pendingConfirmation = null;
          this.render();
          return invokeTalvy(method, params)
            .then(function (response) {
              if (version === self._version) onSuccess(response);
              return response;
            })
            .catch(function (error) {
              if (version === self._version) {
                self._error = error instanceof Error ? error.message : String(error);
                if (error instanceof Error && error.committed === true) {
                  self._writeWarning = true;
                }
              }
              throw error;
            })
            .finally(function () {
              if (version !== self._version) return;
              self._busy = false;
              self.render();
            });
        }

        render() {
          while (this.firstChild !== null) {
            this.removeChild(this.firstChild);
          }

          var card = this._card;
          var root = document.createElement("section");
          root.className = "talvy-card";

          var header = document.createElement("header");
          header.className = "talvy-header";

          var titleEl = document.createElement("h2");
          titleEl.className = "talvy-title";
          titleEl.textContent = card ? card.entity : CONFIG.title;
          header.appendChild(titleEl);

          var meta = document.createElement("div");
          meta.className = "talvy-meta";

          if (card !== null) {
            var countSpan = document.createElement("span");
            countSpan.textContent = String(card.count) + (card.count === 1 ? " row" : " rows");
            meta.appendChild(countSpan);

            var aggregateLabel = formatAggregate(card);
            if (aggregateLabel !== "") {
              var totalSpan = document.createElement("span");
              totalSpan.textContent = aggregateLabel;
              meta.appendChild(totalSpan);
            }
          }

          var refreshBtn = document.createElement("button");
          refreshBtn.type = "button";
          refreshBtn.className = "talvy-btn";
          refreshBtn.textContent = this._busy ? "Loading..." : "Refresh";
          refreshBtn.disabled = this._busy;
          refreshBtn.addEventListener("click", () => {
            var queryParams = card && isRecord(card.query) ? card.query : undefined;
            this.query(queryParams).catch(function () {});
          });
          meta.appendChild(refreshBtn);

          header.appendChild(meta);
          root.appendChild(header);

          if (this._error !== null) {
            var errorBox = document.createElement("div");
            errorBox.className = "talvy-error";
            errorBox.textContent = this._error;
            root.appendChild(errorBox);
          }

          if (this._status !== null) {
            var statusBox = document.createElement("div");
            statusBox.className = "talvy-status";
            statusBox.textContent = this._status;
            root.appendChild(statusBox);
          }

          var pending = this._pendingConfirmation !== null
            ? this._pendingConfirmation
            : (card !== null && isRecord(card.pendingConfirmation) ? card.pendingConfirmation : null);
          if (pending !== null) {
            var banner = document.createElement("div");
            banner.className = "talvy-confirmation";

            var summaryEl = document.createElement("span");
            summaryEl.textContent = String(pending.summary || "Confirmation required.");
            banner.appendChild(summaryEl);

            banner.appendChild(document.createTextNode(" Review this request in the signed-in app."));
            root.appendChild(banner);
          }

          if (card === null) {
            var waiting = document.createElement("p");
            waiting.className = "talvy-empty";
            waiting.textContent = "Waiting for tool result...";
            root.appendChild(waiting);
          } else if (card.rows.length === 0) {
            var empty = document.createElement("p");
            empty.className = "talvy-empty";
            empty.textContent = "No records found.";
            root.appendChild(empty);
          } else {
            var wrap = document.createElement("div");
            wrap.className = "talvy-table-wrap";
            var table = document.createElement("table");
            table.className = "talvy-table";

            var columns = collectColumns(card.rows);
            var thead = document.createElement("thead");
            var headRow = document.createElement("tr");
            for (var c = 0; c < columns.length; c += 1) {
              var th = document.createElement("th");
              th.textContent = columns[c];
              headRow.appendChild(th);
            }
            thead.appendChild(headRow);
            table.appendChild(thead);

            var tbody = document.createElement("tbody");
            for (var r = 0; r < card.rows.length; r += 1) {
              var rowData = card.rows[r];
              var tr = document.createElement("tr");
              for (var k = 0; k < columns.length; k += 1) {
                var td = document.createElement("td");
                td.textContent = isRecord(rowData) ? formatValue(rowData[columns[k]]) : "";
                tr.appendChild(td);
              }
              tbody.appendChild(tr);
            }
            table.appendChild(tbody);
            wrap.appendChild(table);
            root.appendChild(wrap);
          }

          this.appendChild(root);
        }
      }

      if (!customElements.get("talvy-card")) {
        customElements.define("talvy-card", TalvyMcpCardElement);
      }

      var cardEl = document.getElementById("talvy-root");

      if (cardEl !== null) {
        cardEl.addEventListener("talvy-query", function (event) {
          if (event instanceof CustomEvent) {
            cardEl.query(event.detail).catch(function () {});
          }
        });
        cardEl.addEventListener("talvy-action", function (event) {
          if (event instanceof CustomEvent) {
            cardEl.act(event.detail).catch(function () {});
          }
        });
      }

      window.addEventListener("message", function (event) {
        if (event.source !== host || !event.origin || event.origin === "null") return;
        if (hostOrigin && event.origin !== hostOrigin) return;
        var msg = event.data;
        if (!isRecord(msg) || msg.jsonrpc !== "2.0") {
          return;
        }

        if (typeof msg.id === "string" && pendingRequests.has(msg.id)) {
          var pending = pendingRequests.get(msg.id);
          pendingRequests.delete(msg.id);
          clearTimeout(pending.timer);
          if (isRecord(msg.error)) {
            pending.reject(rpcError(String(msg.error.message || "RPC error"), msg.error.data));
          } else {
            pending.resolve(msg.result);
          }
          return;
        }

        if (
          (msg.method === "ui/notifications/tool-result" || msg.method === "talvy/card-update") &&
          cardEl !== null
        ) {
          var nextCard = extractCardFromPayload(msg.params);
          if (nextCard !== null) {
            // A sandboxed frame may have no referrer. Pin its parent on the first card.
            if (!hostOrigin) hostOrigin = event.origin;
            cardEl.card = nextCard;
          }
        }
      });
    })();
  </script>
</body>
</html>`;
}
