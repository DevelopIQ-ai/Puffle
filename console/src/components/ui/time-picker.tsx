"use client"

import { useEffect, useRef, useState } from "react"
import { ClockIcon } from "@/components/ui/icons"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { pillClass } from "@/components/ui/pill-controls"
import { cn } from "@/lib/utils"

const HOURS = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0"))
const MINUTES = Array.from({ length: 60 }, (_, minute) => String(minute).padStart(2, "0"))

function TimeColumn({
  label,
  values,
  selected,
  open,
  onSelect,
}: {
  label: string
  values: string[]
  selected: string
  open: boolean
  onSelect: (value: string) => void
}) {
  const list = useRef<HTMLDivElement | null>(null)
  // Bring the chosen value into view each time the picker opens.
  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => {
      list.current?.querySelector<HTMLElement>("[aria-selected=true]")?.scrollIntoView({ block: "center" })
    })
    return () => cancelAnimationFrame(frame)
  }, [open])
  return (
    <div
      aria-label={label}
      className="flex max-h-56 w-14 flex-col gap-0.5 overflow-y-auto p-1 [scrollbar-width:thin]"
      ref={list}
      role="listbox"
    >
      {values.map((value) => (
        <button
          aria-selected={value === selected}
          className={cn(
            "shrink-0 cursor-pointer rounded-[6px] py-1.5 text-center text-body tabular-nums text-[#3F3F3F] transition-colors hover:bg-muted dark:text-foreground",
            value === selected && "bg-tray font-medium hover:bg-tray",
          )}
          key={value}
          onClick={() => onSelect(value)}
          role="option"
          type="button"
        >
          {value}
        </button>
      ))}
    </div>
  )
}

export interface TimePickerProps {
  /** "HH:MM", 24-hour. */
  value: string
  onValueChange: (value: string) => void
  /** Only the minute is chosen, e.g. "at :15 past every hour". */
  minuteOnly?: boolean
  className?: string
  "aria-label": string
}

/**
 * A time pill that opens hour and minute columns. Choosing a minute
 * finishes the choice; choosing an hour keeps the picker open for the minute.
 */
export function TimePicker({ value, onValueChange, minuteOnly = false, className, "aria-label": ariaLabel }: TimePickerProps) {
  const [open, setOpen] = useState(false)
  const [hour = "09", minute = "00"] = value.split(":")
  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger asChild>
        <button aria-label={ariaLabel} className={cn(pillClass, "cursor-pointer tabular-nums", className)} type="button">
          {minuteOnly ? `:${minute}` : `${hour}:${minute}`}
          <ClockIcon aria-hidden="true" className="size-3.5 text-[#7A7979] dark:text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-auto divide-x divide-[#EAEAEA] rounded-[8px] border border-[#EAEAEA] bg-popover p-0 shadow-[var(--puffle-shadow)] ring-0 dark:divide-border dark:border-border">
        {!minuteOnly && (
          <TimeColumn
            label="Hour"
            onSelect={(next) => onValueChange(`${next}:${minute}`)}
            open={open}
            selected={hour}
            values={HOURS}
          />
        )}
        <TimeColumn
          label="Minute"
          onSelect={(next) => {
            onValueChange(`${hour}:${next}`)
            setOpen(false)
          }}
          open={open}
          selected={minute}
          values={MINUTES}
        />
      </PopoverContent>
    </Popover>
  )
}
