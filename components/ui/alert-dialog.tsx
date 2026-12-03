"use client"

import * as React from "react"
import { AlertDialog as Primitive } from "radix-ui"
import { cn } from "cn"

const AlertDialog = Primitive.Root
const AlertDialogTrigger = Primitive.Trigger
const AlertDialogCancel = Primitive.Cancel
const AlertDialogAction = Primitive.Action
function AlertDialogContent({ className, ...props }: React.ComponentProps<typeof Primitive.Content>) { return <Primitive.Portal><Primitive.Overlay className="fixed inset-0 z-50 bg-black/20 backdrop-blur-xs" /><Primitive.Content className={cn("fixed top-1/2 left-1/2 z-50 grid w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover p-5 text-popover-foreground ring-1 ring-foreground/10", className)} {...props} /></Primitive.Portal> }
function AlertDialogHeader(props: React.ComponentProps<"div">) { return <div className="grid gap-2" {...props} /> }
function AlertDialogFooter(props: React.ComponentProps<"div">) { return <div className="flex justify-end gap-2" {...props} /> }
function AlertDialogTitle(props: React.ComponentProps<typeof Primitive.Title>) { return <Primitive.Title className="font-medium" {...props} /> }
function AlertDialogDescription(props: React.ComponentProps<typeof Primitive.Description>) { return <Primitive.Description className="text-sm text-muted-foreground" {...props} /> }
export { AlertDialog, AlertDialogTrigger, AlertDialogCancel, AlertDialogAction, AlertDialogContent, AlertDialogHeader, AlertDialogFooter, AlertDialogTitle, AlertDialogDescription }
