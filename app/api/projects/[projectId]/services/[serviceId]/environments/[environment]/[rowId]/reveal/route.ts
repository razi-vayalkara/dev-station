import { handleServiceEnvironmentGateway } from "@/lib/daemon/service-environment-gateway"

type Context = {
  params: Promise<{
    projectId: string
    serviceId: string
    environment: string
    rowId: string
  }>
}
export async function POST(request: Request, { params }: Context) {
  return handleServiceEnvironmentGateway(request, await params, "reveal")
}
