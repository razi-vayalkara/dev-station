import { handlePortGateway } from "@/lib/daemon/port-gateway"

type Context = { params: Promise<{ port: string }> }
export async function GET(request: Request, { params }: Context) {
  return handlePortGateway(request, {
    kind: "inspection",
    port: (await params).port,
  })
}
