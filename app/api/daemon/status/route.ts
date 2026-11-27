import { handleDaemonStatusRequest } from "@/lib/daemon/server"

export async function GET(request: Request) {
  return handleDaemonStatusRequest(request)
}
