import { handleServiceEnvironmentGateway } from "@/lib/daemon/service-environment-gateway"

type Context = {
  params: Promise<{ projectId: string; serviceId: string; environment: string }>
}
export async function GET(request: Request, { params }: Context) {
  return handleServiceEnvironmentGateway(request, await params, "list")
}
export async function PUT(request: Request, { params }: Context) {
  return handleServiceEnvironmentGateway(request, await params, "save")
}
