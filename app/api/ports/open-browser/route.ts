import { handlePortGateway } from "@/lib/daemon/port-gateway"

export async function POST(request: Request) {
  return handlePortGateway(request, { kind: "open-browser" })
}
