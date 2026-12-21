import { handleServiceGateway } from "@/lib/daemon/service-gateway"

type Context = { params: Promise<{ projectId: string; serviceId: string }> }

export async function POST(request: Request, { params }: Context) {
  const ids = await params
  return handleServiceGateway(request, { kind: "discovered-run", ...ids })
}
