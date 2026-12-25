import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: [
    "@privy-io/react-auth",
    "leaflet",
    "@react-google-maps/api",
  ],
};

export default nextConfig;
