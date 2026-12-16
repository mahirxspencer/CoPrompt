/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: false, // Prevents double-mounting WebSockets in development
  // Keep next dev from creating or editing AGENTS.md in this repository.
  agentRules: false,
  experimental: {
    agentUpgrade: false,
  },
};

export default nextConfig;
