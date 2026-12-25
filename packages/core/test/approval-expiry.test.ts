import { describe, expect, it } from "vitest";
import { ana, openShop, stage } from "./helpers/shop.js";

describe("an approval that expires while it is checked", () => {
  it("does not run after talvy_check said that it never will", async () => {
    let time = 1_000_000;
    let askPermission = async (): Promise<boolean> => true;
    const { runtime, refunds } = openShop({ now: () => time, authorize: () => askPermission() });
    const { confirmation } = await stage(runtime);
    let allow = (_allowed: boolean): void => undefined;
    const asked = new Promise<void>((resolve) => {
      askPermission = () =>
        new Promise((answer) => {
          allow = answer;
          resolve();
        });
    });

    time += 5 * 60_000 - 1;
    const approving = expect(runtime.confirmAction(ana, confirmation.confirmationId)).rejects.toMatchObject({
      code: "CONFIRMATION_EXPIRED",
    });
    await asked;
    time += 2;
    const report = await runtime.checkApproval(ana, confirmation.confirmationId);
    allow(true);
    await approving;

    expect({ said: report.status, refunds }).toEqual({ said: "expired", refunds: [] });
  });
});
