import type { NextConfig } from "next"

const requestedDistDir = process.env.DEVSTATION_NEXT_DIST_DIR
const distDir =
  requestedDistDir && /^\.next\/verification-\d{1,5}$/.test(requestedDistDir)
    ? requestedDistDir
    : undefined

const nextConfig: NextConfig = {
  outputFileTracingRoot: process.cwd(),
  turbopack: { root: process.cwd() },
  ...(distDir ? { distDir } : {}),
}

export default nextConfig
