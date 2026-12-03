import { handleRuntimeGateway } from "@/lib/daemon/runtime-gateway"

type Context = { params: Promise<{ projectId: string }> }
export async function GET(request: Request, { params }: Context) {
  return handleRuntimeGateway(request, { kind: "runtime-list", projectId: (await params).projectId })
}
