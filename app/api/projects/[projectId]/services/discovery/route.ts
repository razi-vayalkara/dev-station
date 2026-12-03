import { handleServiceGateway } from "@/lib/daemon/service-gateway"

type Context = { params: Promise<{ projectId: string }> }

export async function POST(request: Request, { params }: Context) {
  return handleServiceGateway(request, {
    kind: "directory-discovery",
    ...(await params),
  })
}
