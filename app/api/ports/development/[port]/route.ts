import { handlePortGateway } from "@/lib/daemon/port-gateway"

export async function GET(
  request: Request,
  { params }: { params: Promise<{ port: string }> }
) {
  return handlePortGateway(request, {
    kind: "development",
    port: (await params).port,
  })
}
