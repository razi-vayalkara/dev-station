import { handleTerminalGateway } from "@/lib/daemon/server"
type Context = { params: Promise<{ terminalId: string }> }
export async function POST(request: Request, context: Context) {
  return handleTerminalGateway(request, {
    kind: "attach",
    id: (await context.params).terminalId,
  })
}
