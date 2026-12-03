import { PageHeader } from "@/components/shared/page-header"
import { SettingsPanel } from "@/components/settings/settings-panel"
import packageMetadata from "@/package.json"

export const metadata = { title: "Settings" }

export default function SettingsPage() {
  return (
    <div className="mx-auto grid max-w-4xl gap-6">
      <PageHeader title="Settings" description="Manage local presentation preferences and inspect runtime health." />
      <SettingsPanel applicationVersion={packageMetadata.version} />
    </div>
  )
}
