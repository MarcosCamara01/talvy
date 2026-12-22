import { wgslTurbopackRule } from "@vgpu/wgsl/next";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["@libsql/client"],
  transpilePackages: ["@talvy/client", "@talvy/core", "@talvy/drizzle", "@talvy/next", "@talvy/react"],
  turbopack: { rules: { "*.wgsl": wgslTurbopackRule({ minify: true }) } },
};

export default nextConfig;
