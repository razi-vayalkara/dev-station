import { Skeleton } from "@/components/ui/skeleton"

export default function LoadingProject() {
  return (
    <div role="status" className="mx-auto grid max-w-5xl gap-6">
      <span className="sr-only">Loading project details</span>
      <Skeleton aria-hidden="true" className="h-8 w-40 motion-reduce:animate-none" />
      <Skeleton aria-hidden="true" className="h-28 w-full motion-reduce:animate-none" />
    </div>
  )
}
