import { handleServiceGateway } from "@/lib/daemon/service-gateway"

type Context = { params: Promise<{ projectId: string; serviceId: string }> }

export async function GET(request: Request, { params }: Context) {
  const { projectId, serviceId } = await params
  return handleServiceGateway(request, { kind: "service-detail", projectId, serviceId })
}

export async function PATCH(request: Request, { params }: Context) {
  const { projectId, serviceId } = await params
  return handleServiceGateway(request, { kind: "service-update", projectId, serviceId })
}

export async function DELETE(request: Request, { params }: Context) {
  const { projectId, serviceId } = await params
  return handleServiceGateway(request, { kind: "service-remove", projectId, serviceId })
}
