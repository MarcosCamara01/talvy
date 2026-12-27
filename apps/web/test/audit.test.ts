import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { AUDIT_SCENARIOS } from "../src/audit/scenarios";

const root = fileURLToPath(new URL("../../../", import.meta.url));

const fixtures = {
  "unscoped-saas": {
    "package.json": JSON.stringify({ name: "billing", dependencies: { express: "*" } }),
    "schema.prisma": ["Invoice", "Ticket"].map((name) =>
      `model ${name} {\n id Int @id\n tenantId String\n title String\n apiKey String\n}`).join("\n"),
    "entities.ts": `import { createPrismaEntity } from "@talvy/prisma";
export const invoices = createPrismaEntity({ name: "invoices", model: "invoice", expose: ["id", "title", "apiKey"] });
export const tickets = createPrismaEntity({ name: "tickets", model: "ticket", expose: ["id", "title"] });`,
  },
  "partial-coverage": {
    "package.json": JSON.stringify({ name: "portal", dependencies: { express: "*" } }),
    "routes.ts": `import express from "express";
import { list } from "unavailable";
const app = express();
app.get("/status", () => "ok");
app.get("/tasks", list);`,
    "schema.prisma": "model Task {\n id Int @id\n title String\n}",
  },
  "missing-orm": {
    "package.json": JSON.stringify({ name: "legacy-api", dependencies: { express: "*", typeorm: "*" } }),
    "models.ts": 'import { Entity } from "typeorm";\n@Entity()\nexport class Account {}',
  },
};

it.each(AUDIT_SCENARIOS)("matches the CLI report for $id", (scenario) => {
  const temp = mkdtempSync(join(tmpdir(), "talvy-audit-web-"));
  try {
    let dir = "examples/next-store";
    if (scenario.id !== "hardened-talvy") {
      dir = temp;
      for (const [file, text] of Object.entries(fixtures[scenario.id])) writeFileSync(join(dir, file), text);
    }
    const output = execFileSync(process.execPath, ["packages/cli/dist/cli.js", "audit", "--dir", dir], {
      cwd: root, encoding: "utf8",
    });
    const score = scenario.verdict.kind === "scored" ? `${scenario.verdict.score} of 100` : "not judged";
    expect(output).toContain(`Agent Readiness Score: ${score}`);
    expect(output).toContain(scenario.terminalOutput.split("\n\nExit code")[0]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
