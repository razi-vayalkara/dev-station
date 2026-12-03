import { handleRuntimeGateway } from "@/lib/daemon/runtime-gateway"

type Context = { params: Promise<{ projectId: string; serviceId: string }> }
export async function POST(request: Request, { params }: Context) {
  const { projectId, serviceId } = await params
  return handleRuntimeGateway(request, { kind: "service-operation", projectId, serviceId, operation: "restart" })
}
