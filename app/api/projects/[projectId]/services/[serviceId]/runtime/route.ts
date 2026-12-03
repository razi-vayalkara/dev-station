import { handleRuntimeGateway } from "@/lib/daemon/runtime-gateway"

type Context = { params: Promise<{ projectId: string; serviceId: string }> }
export async function GET(request: Request, { params }: Context) {
  const { projectId, serviceId } = await params
  return handleRuntimeGateway(request, { kind: "runtime-detail", projectId, serviceId })
}
