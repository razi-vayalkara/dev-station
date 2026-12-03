import { handleProjectGateway } from "@/lib/daemon/server"
export function GET(request: Request) { return handleProjectGateway(request, { kind: "project-list" }) }
export function POST(request: Request) { return handleProjectGateway(request, { kind: "project-create" }) }
