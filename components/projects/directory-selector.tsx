"use client"

import { useQuery } from "@tanstack/react-query"
import { ArrowUp, Folder, HardDrive, RefreshCw } from "lucide-react"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { fetchDirectories, fetchRoots, projectKeys } from "@/lib/projects/browser-client"

export function DirectorySelector({ open, initialPath, onOpenChange, onSelect, restoreFocus }: { open: boolean; initialPath: string; onOpenChange: (open: boolean) => void; onSelect: (path: string) => void; restoreFocus: () => void }) {
  const roots = useQuery({ queryKey: projectKeys.roots, queryFn: ({ signal }) => fetchRoots(signal), enabled: open, staleTime: 30_000 })
  const [path, setPath] = useState(initialPath)
  const [draft, setDraft] = useState(initialPath)
  const listing = useQuery({ queryKey: projectKeys.directories(path), queryFn: ({ signal }) => fetchDirectories(path, signal), enabled: open && /^[A-Za-z]:[\\/]/.test(path), retry: false })
  const navigate = (next: string) => { setPath(next); setDraft(next) }
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent className="max-h-[calc(100dvh-2rem)] max-w-2xl overflow-y-auto" onCloseAutoFocus={(event) => { event.preventDefault(); restoreFocus() }}><DialogHeader><DialogTitle>Select project folder</DialogTitle><DialogDescription>Browse supported local directories. Local Station will not modify their contents.</DialogDescription></DialogHeader>
    {roots.isError && <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm text-destructive">Cannot load local drives. Check the daemon connection or enter a path manually.</p>
      <Button type="button" variant="outline" size="sm" onClick={() => void roots.refetch()}>Retry drives</Button>
    </div>}
    <div className="flex flex-wrap gap-2">{roots.data?.map((root) => <Button key={root.path} type="button" variant={path.startsWith(root.path.slice(0, 2)) ? "secondary" : "outline"} size="sm" onClick={() => navigate(root.path)}><HardDrive />{root.path}</Button>)}</div>
    <div className="flex gap-2"><Input onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); navigate(draft) } }} aria-label="Absolute directory path" value={draft} onChange={(event) => setDraft(event.target.value)} className="font-mono" /><Button type="button" variant="outline" onClick={() => navigate(draft)}>Go</Button><Button type="button" variant="ghost" size="icon" aria-label="Refresh directory" onClick={() => listing.refetch()}><RefreshCw /></Button></div>
    <div className="flex items-center gap-2 text-xs text-muted-foreground"><Button type="button" variant="ghost" size="icon-sm" aria-label="Go to parent directory" disabled={!listing.data?.parentPath} onClick={() => listing.data?.parentPath && navigate(listing.data.parentPath)}><ArrowUp /></Button><span className="min-w-0 truncate font-mono">{listing.data?.currentPath ?? path}</span></div>
    <div className="max-h-80 min-h-48 overflow-y-auto rounded-lg border p-1" role="group" aria-label="Directories">{listing.isLoading && <p className="p-4 text-sm text-muted-foreground">Loading directories…</p>}{listing.isError && <p className="p-4 text-sm text-destructive">This directory is unavailable or unsupported.</p>}{listing.data?.directories.length === 0 && <p className="p-4 text-sm text-muted-foreground">No child directories.</p>}{listing.data?.directories.map((directory) => <Button type="button" variant="ghost" key={directory.path} className="w-full justify-start" onClick={() => navigate(directory.path)}><Folder className="size-4" /><span className="truncate">{directory.name}</span></Button>)}{listing.data?.truncated && <p className="p-2 text-xs text-muted-foreground">Only the first {listing.data.limit} directories are shown.</p>}</div>
    <DialogFooter><Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button><Button type="button" disabled={!listing.data?.currentPath} onClick={() => { if (listing.data) { onSelect(listing.data.currentPath); onOpenChange(false) } }}>Select Folder</Button></DialogFooter>
  </DialogContent></Dialog>
}
