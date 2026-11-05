import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@lobehub/fluent-emoji"],
  turbopack: {
    root: process.cwd(),
  },
};

export default nextConfig;
