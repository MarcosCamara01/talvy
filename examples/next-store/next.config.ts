import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["@libsql/client"],
  transpilePackages: [
    "@talvy/core",
    "@talvy/drizzle",
    "@talvy/client",
    "@talvy/react",
    "@talvy/next",
    "@talvy/ai-sdk",
    "@talvy/mcp",
  ],
};

export default nextConfig;
