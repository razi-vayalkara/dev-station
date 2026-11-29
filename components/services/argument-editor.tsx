"use client"

import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

export function ArgumentEditor({ id, label, value, onChange, placeholder }: { id: string; label: string; value: string[]; onChange: (value: string[]) => void; placeholder?: string }) {
  const update = (index: number, argument: string) => onChange(value.map((item, itemIndex) => itemIndex === index ? argument : item))
  const move = (index: number, offset: number) => { const next = [...value]; [next[index], next[index + offset]] = [next[index + offset], next[index]]; onChange(next) }
  return <fieldset className="grid gap-2"><legend className="text-sm font-medium">{label}</legend>
    {value.length === 0 && <p className="text-xs text-muted-foreground">No arguments configured. Values are stored separately and are never split on spaces.</p>}
    {value.map((argument, index) => <div className="flex gap-1" key={`${id}-${index}`}><Input id={`${id}-argument-${index}`} aria-label={`${label} ${index + 1}`} className="font-mono" value={argument} placeholder={placeholder} onChange={(event) => update(index, event.target.value)} /><Button type="button" variant="ghost" size="icon" aria-label={`Move argument ${index + 1} up`} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp /></Button><Button type="button" variant="ghost" size="icon" aria-label={`Move argument ${index + 1} down`} disabled={index === value.length - 1} onClick={() => move(index, 1)}><ArrowDown /></Button><Button type="button" variant="ghost" size="icon" aria-label={`Remove argument ${index + 1}`} onClick={() => onChange(value.filter((_, itemIndex) => itemIndex !== index))}><Trash2 /></Button></div>)}
    <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => onChange([...value, ""])}><Plus />Add argument</Button>
  </fieldset>
}
