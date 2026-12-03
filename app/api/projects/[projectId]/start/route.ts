import { handleRuntimeGateway } from "@/lib/daemon/runtime-gateway"

type Context = { params: Promise<{ projectId: string }> }
export async function POST(request: Request, { params }: Context) {
  return handleRuntimeGateway(request, { kind: "project-operation", projectId: (await params).projectId, operation: "start" })
}
