import { handleProjectGateway } from "@/lib/daemon/server"
type Context = { params: Promise<{ projectId: string }> }
export async function GET(request: Request, { params }: Context) { return handleProjectGateway(request, { kind: "project-detail", id: (await params).projectId }) }
export async function PATCH(request: Request, { params }: Context) { return handleProjectGateway(request, { kind: "project-update", id: (await params).projectId }) }
export async function DELETE(request: Request, { params }: Context) { return handleProjectGateway(request, { kind: "project-remove", id: (await params).projectId }) }
