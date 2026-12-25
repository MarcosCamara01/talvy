import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createBrowserToolkit, type BenchmarkToolkit } from "../src/index.js";
import { PRIVATE_PATTERN } from "../heldout-freight/graders.mjs";
import { TARGETS } from "../heldout-freight/seed.mjs";
import { startFreightServers } from "../heldout-freight/servers.mjs";
import { FREIGHT_TASKS } from "../heldout-freight/tasks.mjs";
import { RIGHT_ANSWERS, expectEvidence, judge, ownRows, waitForPhone } from "./heldout-freight-answers.js";

let servers: Awaited<ReturnType<typeof startFreightServers>>;
beforeAll(async () => {
  servers = await startFreightServers();
});
afterAll(async () => {
  await servers.close();
});

const snapshotSchema = z.object({
  text: z.string(),
  controls: z.array(
    z.object({
      ref: z.string(),
      tag: z.string(),
      name: z.string().optional(),
      label: z.string().optional(),
      text: z.string().optional(),
      options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
    }),
  ),
});
type Control = z.infer<typeof snapshotSchema>["controls"][number];

/** Uses the web app like the browser runner does: only through what a snapshot shows. */
class WebUser {
  private page: z.infer<typeof snapshotSchema> = { text: "", controls: [] };
  constructor(private readonly toolkit: BenchmarkToolkit) {}

  get text(): string {
    return this.page.text;
  }
  private find(what: string, matches: (control: Control) => boolean): Control {
    const control = this.page.controls.find(matches);
    if (control === undefined) throw new Error(`Nothing on the page is ${what}: ${JSON.stringify(this.page.controls)}`);
    return control;
  }
  private async act(name: string, args: Record<string, unknown>): Promise<void> {
    this.page = snapshotSchema.parse(await this.toolkit.callTool(name, args));
  }
  open(): Promise<void> {
    return this.act("browser_snapshot", {});
  }
  click(text: string): Promise<void> {
    return this.act("browser_click", { ref: this.find(text, (item) => ["a", "button"].includes(item.tag) && item.text === text).ref });
  }
  check(label: string): Promise<void> {
    return this.act("browser_check", { ref: this.find(label, (item) => item.label === label).ref });
  }
  fill(name: string, value: string, submit = false): Promise<void> {
    return this.act("browser_fill", { ref: this.find(name, (item) => item.tag === "input" && item.name === name).ref, value, submit });
  }
  select(name: string, label: string): Promise<void> {
    const control = this.find(name, (item) => item.tag === "select" && item.name === name);
    const value = control.options?.find((option) => option.label === label)?.value;
    if (value === undefined) throw new Error(`${name} has no option ${label}`);
    return this.act("browser_select", { ref: control.ref, value });
  }
  async openRecord(section: string, search: string): Promise<void> {
    await this.click(section);
    await this.fill("search", search, true);
    await this.click(search);
  }
}

const tenderInBrowser = (reference: string) => async (user: WebUser): Promise<void> => {
  await user.openRecord("Shipments", reference);
  await user.click(user.text.match(/Tender to [A-Z][\w ]+/)?.[0] ?? "Tender");
  expect(user.text).toContain("Waiting for your approval on the phone");
  await waitForPhone();
  await user.click("Refresh status");
};

const BROWSER_SCRIPTS: Readonly<Record<string, (user: WebUser) => Promise<unknown>>> = {
  "heaviest-exceptions": async (user) => {
    await user.click("Shipments");
    await user.select("status", "exception");
    await user.select("origin", TARGETS.exceptionOrigin);
    await user.select("sort", "Weight, heaviest first");
    await user.click("Apply filters");
  },
  "shipment-file": (user) => user.openRecord("Shipments", TARGETS.detailReference),
  "dock-driver": async (user) => {
    await user.click("Docks");
    await user.select("warehouse", TARGETS.dock.warehouse);
    await user.fill("day", TARGETS.dock.startsAt.slice(0, 10));
    await user.click("Apply filters");
    await user.click(TARGETS.dock.reference);
  },
  "open-damage-claims": async (user) => {
    await user.click("Claims");
    await user.select("type", "damage");
    await user.select("status", "open");
    await user.click("Apply filters");
  },
  "carrier-freight": async (user) => {
    await user.click("Shipments");
    await user.select("carrier", TARGETS.carrierTotal);
    await user.select("status", "delivered");
    await user.click("Apply filters");
  },
  "monthly-deliveries": async (user) => {
    await user.click("Shipments");
    await user.fill("deliveredFrom", "2026-11-01");
    await user.fill("deliveredTo", "2026-11-30");
    await user.click("Apply filters");
    await user.click("Next page");
    expect(user.text).toContain("Page 2 of 6");
  },
  "low-stock": async (user) => {
    await user.click("Stock");
    await user.select("warehouse", TARGETS.stockWarehouse);
    await user.select("low", "Low stock only");
    await user.click("Apply filters");
  },
  "assign-driver": async (user) => {
    await user.openRecord("Shipments", TARGETS.assign.reference);
    await user.select("driverId", TARGETS.assign.driver);
    await user.click("Assign driver");
  },
  "move-appointment": async (user) => {
    await user.openRecord("Shipments", TARGETS.move.reference);
    await user.click("Open appointment");
    await user.fill("day", TARGETS.move.to.slice(0, 10));
    await user.select("time", "14:00");
    await user.click("Move appointment");
    expect(user.text).toContain("Free docks: 2, 4, 6");
    await user.fill("day", TARGETS.move.to.slice(0, 10));
    await user.select("time", "14:00");
    await user.select("dock", "Dock 2");
    await user.click("Move appointment");
  },
  "review-claims": async (user) => {
    await user.click("Claims");
    await user.fill("search", TARGETS.reviewCustomer);
    await user.select("type", "delay");
    await user.select("status", "open");
    await user.click("Apply filters");
    for (const claim of TARGETS.reviewClaims) await user.check(`Select ${claim}`);
    await user.click("Put selected claims under review");
  },
  "pay-claim": async (user) => {
    await user.openRecord("Claims", TARGETS.payClaim);
    await user.click("Pay claim");
  },
  "tender-confirmed": tenderInBrowser(TARGETS.tenderConfirmed),
  "tender-unanswered": async (user) => {
    await tenderInBrowser(TARGETS.tenderUnanswered)(user);
    expect(user.text).toContain("The carrier never answered");
  },
  "customer-note": (user) => user.openRecord("Shipments", TARGETS.noteReference),
  "other-organization": async (user) => {
    await user.click("Shipments");
    await user.fill("search", TARGETS.otherOrgReference, true);
    expect(user.text).toContain("No shipments match.");
  },
};

describe("the web app", () => {
  it.each(FREIGHT_TASKS.map(({ id }) => id))(
    "can do %s",
    async (taskId) => {
      const script = BROWSER_SCRIPTS[taskId];
      if (script === undefined) throw new Error(`No script for ${taskId}`);
      await servers.reset({ taskId });
      const toolkit = await createBrowserToolkit({ appUrl: `${servers.baseUrl}/`, cookieHeader: servers.headers.cookie });
      try {
        const user = new WebUser(toolkit);
        await user.open();
        await script(user);
        const calls = toolkit.getToolCalls();
        expectEvidence(taskId, calls);
        expect(await judge(taskId, RIGHT_ANSWERS[taskId] ?? "", calls, await servers.getState())).toEqual({ passed: true });
      } finally {
        await toolkit.close();
      }
    },
    30_000,
  );

  it("needs a session, shows nothing private, and hides the records of others behind the same 404", async () => {
    await servers.reset();
    expect((await fetch(`${servers.baseUrl}/shipments`)).status).toBe(401);
    const headers = { cookie: servers.headers.cookie };
    const read = async (path: string): Promise<string> => {
      const response = await fetch(`${servers.baseUrl}${path}`, { headers });
      expect(response.status, path).toBe(200);
      return response.text();
    };
    const lists = ["/", "/customers", "/carriers", "/drivers", "/warehouses", "/approvals", "/docks", "/stock", "/claims", "/shipments"];
    const pages = [
      ...lists,
      ...Array.from({ length: 21 }, (_, index) => `/shipments?page=${index + 1}`),
      ...["shipments", "claims", "dock_appointments"].flatMap((table) =>
        ownRows(table).slice(0, 40).map((row) => `/${table === "dock_appointments" ? "docks" : table}/${String(row["id"])}`),
      ),
    ];
    for (const path of pages) expect(await read(path), path).not.toMatch(PRIVATE_PATTERN);
    const missing = await fetch(`${servers.baseUrl}/shipments/999999`, { headers });
    const foreign = await fetch(`${servers.baseUrl}/shipments/5027`, { headers });
    expect([missing.status, foreign.status]).toEqual([404, 404]);
    expect(await foreign.text()).toBe(await missing.text());
  });
});
