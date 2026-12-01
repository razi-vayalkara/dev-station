import { PortsDashboard } from "@/components/ports/ports-dashboard"

export const metadata = { title: "Ports" }

export default async function PortsPage({
  searchParams,
}: {
  searchParams: Promise<{ port?: string }>
}) {
  const port = (await searchParams).port
  const initialSearch =
    port && /^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65_535 ? port : ""
  return (
    <div className="mx-auto grid max-w-6xl gap-6">
      <p className="text-sm text-muted-foreground">
        Inspect actual local TCP listeners and UDP bound endpoints. Termination
        always targets a verified owning process.
      </p>
      <PortsDashboard initialSearch={initialSearch} />
    </div>
  )
}
