import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["ssh2"],
  output: "standalone",
  experimental: {
    webpackBuildWorker: false,
  },
};

export default nextConfig;
