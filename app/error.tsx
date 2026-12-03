"use client"

import { CircleAlert } from "lucide-react"

import { EmptyState } from "@/components/shared/empty-state"
import { PageHeader } from "@/components/shared/page-header"
import { Button } from "@/components/ui/button"

export default function ErrorPage({ retry }: { retry: () => void }) {
  return (
    <div className="mx-auto grid max-w-5xl gap-6">
      <PageHeader title="Page unavailable" />
      <EmptyState
        icon={<CircleAlert />}
        title="The page could not load"
        description="Try loading the page again."
        actions={<Button onClick={() => retry()}>Try again</Button>}
      />
    </div>
  )
}
