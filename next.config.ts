import type { NextConfig } from "next"

const requestedDistDir = process.env.DEVSTATION_NEXT_DIST_DIR
const distDir =
  requestedDistDir && /^\.next\/verification-\d{1,5}$/.test(requestedDistDir)
    ? requestedDistDir
    : undefined

const nextConfig: NextConfig = {
  images: { unoptimized: true },
  outputFileTracingRoot: process.cwd(),
  turbopack: { root: process.cwd() },
  // Installed binaries can be read-only. Keep regenerated route entries in memory.
  ...(process.env.DEVSTATION_LAUNCHER_MODE === "1" && {
    experimental: { isrFlushToDisk: false },
  }),
  ...(distDir ? { distDir } : {}),
}

export default nextConfig
