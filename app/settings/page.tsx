import { SettingsPanel } from "@/components/settings/settings-panel"
import { connection } from "next/server"
import packageMetadata from "@/package.json"

export const metadata = { title: "Settings" }

export default async function SettingsPage() {
  await connection()
  return (
    <div className="grid w-full min-w-0 gap-6">
      <p className="text-sm text-muted-foreground">
        Manage local presentation preferences and inspect runtime health.
      </p>
      <SettingsPanel
        applicationVersion={packageMetadata.version}
        launcherManaged={process.env.DEVSTATION_LAUNCHER_MODE === "1"}
      />
    </div>
  )
}
