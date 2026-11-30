import { handleTerminalGateway } from "@/lib/daemon/server"
type Context = { params: Promise<{ terminalId: string }> }
export async function GET(request: Request, context: Context) {
  return handleTerminalGateway(request, {
    kind: "get",
    id: (await context.params).terminalId,
  })
}
export async function PATCH(request: Request, context: Context) {
  return handleTerminalGateway(request, {
    kind: "rename",
    id: (await context.params).terminalId,
  })
}
export async function DELETE(request: Request, context: Context) {
  return handleTerminalGateway(request, {
    kind: "terminate",
    id: (await context.params).terminalId,
  })
}
