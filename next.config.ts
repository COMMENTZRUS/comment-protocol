import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  transpilePackages: [
    "@privy-io/react-auth",
    "leaflet",
    "@react-google-maps/api",
  ],
};

export default nextConfig;
