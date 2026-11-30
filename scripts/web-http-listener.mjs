import { createServer } from "node:http"

export function createWebHttpListener() {
  const server = createServer({
    headersTimeout: 5_000,
    requestTimeout: 10_000,
    connectionsCheckingInterval: 500,
    keepAliveTimeout: 5_000,
  })
  server.maxHeadersCount = 100
  return server
}
