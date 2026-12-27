import { createTalvyWellKnownHandler } from "@talvy/next";
import { getStoreRuntime } from "../../../talvy/runtime";

export async function GET() {
  const { runtime } = await getStoreRuntime();
  const handler = createTalvyWellKnownHandler({
    requireAuthForCatalog: false,
    runtime,
    name: "Talvy Store",
    description:
      "Reference e-commerce catalog with zero-inference UI cards, lazy reviews, and two-tier checkout confirmation.",
    endpoints: {
      rpc: "/api/talvy",
      mcp: "/api/mcp",
      manifest: "/.well-known/talvy.json",
    },
    capabilities: {
      zeroInferenceUi: true,
      twoTierConfirmation: true,
      lazyRelations: true,
      webMcp: true,
      mcp: true,
    },
    viewsByEntity: {
      products: ["ProductGridCard", "talvy-card"],
      cartItems: ["CartCard"],
    },
  });
  return handler();
}
