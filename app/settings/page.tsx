import { SettingsPanel } from "@/components/settings/settings-panel"
import packageMetadata from "@/package.json"

export const metadata = { title: "Settings" }

export default function SettingsPage() {
  return (
    <div className="grid w-full min-w-0 gap-6">
      <p className="text-sm text-muted-foreground">
        Manage local presentation preferences and inspect runtime health.
      </p>
      <SettingsPanel applicationVersion={packageMetadata.version} />
    </div>
  )
}
