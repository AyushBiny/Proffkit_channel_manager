import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: [
    "@proffkit/core",
    "@proffkit/ui",
    "@proffkit/website-templates",
  ],
};

export default nextConfig;
