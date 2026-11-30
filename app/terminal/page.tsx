import { PageHeader } from "@/components/shared/page-header"
import { TerminalWorkspace } from "@/components/terminals/terminal-workspace"

export const metadata = { title: "Terminal" }

export default function TerminalPage() {
  return (
    <div className="flex h-full min-h-0 flex-col gap-6">
      <PageHeader title="Terminal" description="PowerShell workspace for local development." />
      <TerminalWorkspace />
    </div>
  )
}
