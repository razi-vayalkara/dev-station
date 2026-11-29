import { handleProjectGateway } from "@/lib/daemon/server"
export function GET(request: Request) { return handleProjectGateway(request, { kind: "filesystem-directories" }) }
