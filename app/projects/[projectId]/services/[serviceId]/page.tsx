import { ServiceDetailsView } from "@/components/services/service-details"

export const metadata = { title: "Service details" }

export default async function ServiceDetailsPage({
  params,
}: {
  params: Promise<{ projectId: string; serviceId: string }>
}) {
  const { projectId, serviceId } = await params
  return (
    <div className="grid w-full min-w-0 gap-6">
      <ServiceDetailsView projectId={projectId} serviceId={serviceId} />
    </div>
  )
}
