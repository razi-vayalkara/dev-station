import type { ReactNode } from "react"

export function EmptyState({
  icon,
  title,
  description,
  actions,
}: {
  icon: ReactNode
  title: string
  description: string
  actions?: ReactNode
}) {
  return (
    <section className="flex flex-col items-start gap-3 rounded-xl border bg-card p-5 text-card-foreground sm:p-6">
      <div aria-hidden="true" className="flex size-9 items-center justify-center rounded-lg border bg-muted text-muted-foreground [&_svg]:size-4">
        {icon}
      </div>
      <div className="space-y-1">
        <h2 className="text-sm font-semibold">{title}</h2>
        <p className="max-w-prose text-sm text-muted-foreground">{description}</p>
      </div>
      {actions}
    </section>
  )
}
