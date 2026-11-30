import { handleTerminalGateway } from "@/lib/daemon/server"
export function GET(request: Request) {
  return handleTerminalGateway(request, { kind: "list" })
}
export function POST(request: Request) {
  return handleTerminalGateway(request, { kind: "create" })
}
