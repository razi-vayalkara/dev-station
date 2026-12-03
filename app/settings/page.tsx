import { PageHeader } from "@/components/shared/page-header"

export const metadata = { title: "Settings" }

export default function SettingsPage() {
  return (
    <div className="mx-auto grid max-w-3xl gap-6">
      <PageHeader title="Settings" description="Manage DevStation preferences." />
      <section className="space-y-1.5 rounded-xl border bg-card p-5 text-card-foreground">
        <h2 className="text-sm font-semibold">Appearance</h2>
        <p className="text-sm text-muted-foreground">
          Use the theme control in the navigation to select Light, Dark, or System. Your preference is saved in this browser.
        </p>
      </section>
    </div>
  )
}
