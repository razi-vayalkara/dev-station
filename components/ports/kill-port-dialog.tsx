"use client"

import { Unplug } from "lucide-react"
import { useId, useState } from "react"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"

export function KillPortDialog() {
  const id = useId()
  const [port, setPort] = useState("")
  const [touched, setTouched] = useState(false)
  const value = port.trim()
  const valid = /^[0-9]+$/.test(value) && Number(value) >= 1 && Number(value) <= 65535
  const invalid = (touched || port.length > 0) && !valid

  return (
    <Dialog onOpenChange={(open) => {
      if (open) {
        setPort("")
        setTouched(false)
      }
    }}>
      <DialogTrigger asChild>
        <Button variant="outline">
          <Unplug aria-hidden="true" data-icon="inline-start" />
          Kill Port
        </Button>
      </DialogTrigger>
      <DialogContent
        showCloseButton={false}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto motion-reduce:animate-none"
      >
        <DialogHeader>
          <DialogTitle>Kill Port</DialogTitle>
          <DialogDescription>
            Enter the port whose listening process you want to stop.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-2">
          <label htmlFor={id} className="text-sm font-medium">Port number</label>
          <Input
            id={id}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            value={port}
            onChange={(event) => setPort(event.target.value)}
            onBlur={() => setTouched(true)}
            aria-invalid={invalid}
            aria-describedby={id + "-hint"}
            className="font-mono"
          />
          <p
            id={id + "-hint"}
            aria-live="polite"
            className={invalid ? "text-xs text-destructive" : "text-xs text-muted-foreground"}
          >
            {invalid ? "Enter a whole number from 1 to 65535." : "Valid ports: 1–65535."}
          </p>
        </div>
        <p className="rounded-lg border bg-muted/50 px-3 py-2 text-sm text-muted-foreground">
          Process lookup and termination require the local daemon.
        </p>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Cancel</Button>
          </DialogClose>
          <Button variant="destructive" disabled>Kill process</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
