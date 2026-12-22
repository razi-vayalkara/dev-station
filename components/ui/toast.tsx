"use client"

import * as React from "react"
import { X } from "lucide-react"
import { Toast as ToastPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

type ToastMessage = { id: number; message: string }

const ToastContext = React.createContext<{ error(message: string): void } | null>(null)

export function useToast() {
  const context = React.useContext(ToastContext)
  if (!context) throw new Error("useToast requires ToastProvider")
  return context
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [messages, setMessages] = React.useState<ToastMessage[]>([])
  const nextId = React.useRef(0)
  const value = React.useMemo(
    () => ({
      error(message: string) {
        setMessages((current) => [
          ...current,
          { id: ++nextId.current, message },
        ])
      },
    }),
    []
  )

  return (
    <ToastContext.Provider value={value}>
      <ToastPrimitive.Provider swipeDirection="right" duration={5_000}>
        {children}
        {messages.map(({ id, message }) => (
          <ToastPrimitive.Root
            key={id}
            data-slot="toast"
            type="foreground"
            className={cn(
              "group pointer-events-auto relative flex w-full items-center gap-3 rounded-md border border-destructive/40 bg-background p-4 text-foreground shadow-lg",
              "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-80 data-[state=open]:slide-in-from-bottom-full"
            )}
            onOpenChange={(open) => {
              if (!open)
                setMessages((current) => current.filter((item) => item.id !== id))
            }}
          >
            <ToastPrimitive.Title className="min-w-0 flex-1 text-sm font-medium">
              {message}
            </ToastPrimitive.Title>
            <ToastPrimitive.Close
              className="rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              aria-label="Dismiss notification"
            >
              <X className="size-4" />
            </ToastPrimitive.Close>
          </ToastPrimitive.Root>
        ))}
        <ToastPrimitive.Viewport
          data-slot="toast-viewport"
          className="fixed right-0 bottom-0 z-[100] flex max-h-screen w-full max-w-[420px] list-none flex-col gap-2 p-4 outline-none"
        />
      </ToastPrimitive.Provider>
    </ToastContext.Provider>
  )
}
