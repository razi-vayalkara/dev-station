import { handlePortGateway } from "@/lib/daemon/port-gateway"

export function GET(request: Request) {
  return handlePortGateway(request, { kind: "development" })
}
