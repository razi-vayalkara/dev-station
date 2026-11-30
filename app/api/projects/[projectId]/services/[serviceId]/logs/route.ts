import { handleLogGateway } from "@/lib/daemon/server"

type Context = { params: Promise<{ projectId: string; serviceId: string }> }

export async function GET(request: Request, { params }: Context) {
  const { projectId, serviceId } = await params
  return handleLogGateway(request, { projectId, serviceId, stream: false })
}
