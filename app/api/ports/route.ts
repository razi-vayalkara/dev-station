import { handlePortGateway } from "@/lib/daemon/port-gateway"

export async function GET(request: Request) {
  return handlePortGateway(request, { kind: "inventory" })
}
