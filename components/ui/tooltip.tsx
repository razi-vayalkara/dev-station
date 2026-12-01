"use client"

import * as React from "react"
import { cn } from "cn"
import { Tooltip as TooltipPrimitive } from "radix-ui"

type TooltipInteractionContextValue = {
  blockPointerOpen(): void
  allowPointerOpen(): void
  requestOpen(open: boolean): void
}

const TooltipInteractionContext =
  React.createContext<TooltipInteractionContextValue | null>(null)

function TooltipProvider({
  delayDuration = 500,
  skipDelayDuration = 300,
  disableHoverableContent = true,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      skipDelayDuration={skipDelayDuration}
      disableHoverableContent={disableHoverableContent}
      {...props}
    />
  )
}

function Tooltip({
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen)
  const pointerOpenBlocked = React.useRef(false)
  const controlled = controlledOpen !== undefined
  const open = controlled ? controlledOpen : uncontrolledOpen
  const openRef = React.useRef(open)
  React.useLayoutEffect(() => {
    openRef.current = open
  }, [open])

  const requestOpen = React.useCallback(
    (nextOpen: boolean) => {
      if (nextOpen && pointerOpenBlocked.current) return
      if (openRef.current === nextOpen) return
      openRef.current = nextOpen
      if (!controlled) setUncontrolledOpen(nextOpen)
      onOpenChange?.(nextOpen)
    },
    [controlled, onOpenChange]
  )

  const interaction = React.useMemo<TooltipInteractionContextValue>(
    () => ({
      blockPointerOpen() {
        pointerOpenBlocked.current = true
        requestOpen(false)
      },
      allowPointerOpen() {
        pointerOpenBlocked.current = false
      },
      requestOpen,
    }),
    [requestOpen]
  )

  return (
    <TooltipInteractionContext.Provider value={interaction}>
      <TooltipPrimitive.Root
        data-slot="tooltip"
        open={open}
        onOpenChange={requestOpen}
        {...props}
      />
    </TooltipInteractionContext.Provider>
  )
}

const TooltipTrigger = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger>
>(function TooltipTrigger(
  { onFocus, onPointerDown, onPointerLeave, ...props },
  forwardedRef
) {
  const interaction = React.useContext(TooltipInteractionContext)

  return (
    <TooltipPrimitive.Trigger
      ref={forwardedRef}
      data-slot="tooltip-trigger"
      onPointerDown={(event) => {
        onPointerDown?.(event)
        if (!event.defaultPrevented) interaction?.blockPointerOpen()
      }}
      onPointerLeave={(event) => {
        onPointerLeave?.(event)
        if (!event.defaultPrevented) interaction?.allowPointerOpen()
      }}
      onFocus={(event) => {
        onFocus?.(event)
        if (event.currentTarget.matches(":focus-visible")) {
          interaction?.allowPointerOpen()
        } else if (!event.defaultPrevented) {
          event.preventDefault()
        }
      }}
      {...props}
    />
  )
})

function TooltipContent({
  className,
  sideOffset = 0,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        className={cn(
          "z-50 inline-flex w-fit max-w-xs origin-(--radix-tooltip-content-transform-origin) items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-xs text-background has-data-[slot=kbd]:pr-1.5 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 **:data-[slot=kbd]:relative **:data-[slot=kbd]:isolate **:data-[slot=kbd]:z-50 **:data-[slot=kbd]:rounded-sm data-[state=delayed-open]:animate-in data-[state=delayed-open]:fade-in-0 data-[state=delayed-open]:zoom-in-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          className
        )}
        {...props}
      >
        {children}
        <TooltipPrimitive.Arrow className="z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px] bg-foreground fill-foreground" />
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  )
}

export { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger }
