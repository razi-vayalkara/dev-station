import { handleProjectGateway } from "@/lib/daemon/server"

export async function POST(request: Request, { params }: { params: Promise<{ projectId: string }> }) {
  return handleProjectGateway(request, { kind: "project-open", id: (await params).projectId })
}
