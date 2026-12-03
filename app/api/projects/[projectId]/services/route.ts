import { handleServiceGateway } from "@/lib/daemon/service-gateway"

type Context = { params: Promise<{ projectId: string }> }

export async function GET(request: Request, { params }: Context) {
  const { projectId } = await params
  return handleServiceGateway(request, { kind: "service-list", projectId })
}

export async function POST(request: Request, { params }: Context) {
  const { projectId } = await params
  return handleServiceGateway(request, { kind: "service-create", projectId })
}
