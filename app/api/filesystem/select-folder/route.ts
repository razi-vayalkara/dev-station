import { handleProjectGateway } from "@/lib/daemon/server"

export function POST(request: Request) {
  return handleProjectGateway(request, { kind: "filesystem-select-folder" })
}
