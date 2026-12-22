import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

// Node's native TypeScript execution requires explicit file extensions on relative ESM imports.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-zA-Z0-9]+$/.test(specifier) &&
      context.parentURL !== undefined
    ) {
      const candidateUrl = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidateUrl))) {
        return { url: candidateUrl.href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

async function main(): Promise<void> {
  const { getStoreDb } = await import("./client");
  const { client } = await getStoreDb();
  try {
    const supplierCount = await client.execute("SELECT count(*) AS total FROM suppliers");
    const productCount = await client.execute("SELECT count(*) AS total FROM products");
    const suppliersTotal = Number(supplierCount.rows[0]?.["total"] ?? 0);
    const productsTotal = Number(productCount.rows[0]?.["total"] ?? 0);
    console.log(
      `Talvy store database ready (${suppliersTotal} suppliers, ${productsTotal} products).`,
    );
  } finally {
    client.close();
  }
}

await main();
