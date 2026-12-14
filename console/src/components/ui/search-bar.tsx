"use client"

import * as React from "react"
import { SearchIcon } from "@/components/ui/icons"
import { cn } from "@/lib/utils"

export interface SearchBarProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "size"> {
  /** The placeholder or label text for search (default: 'Search') */
  text?: string
  /** Custom search icon component or slot. */
  icon?: React.ReactNode
  /** Slot for extra actions/adornments on the right (e.g., keyboard shortcut, clear button) */
  endAdornment?: React.ReactNode
  /** Callback fired when user presses Enter with the current search term */
  onSearch?: (value: string) => void
  /** Custom classes for the container box */
  className?: string
  /** Custom classes for the inner input field */
  inputClassName?: string
}

const SearchBar = React.forwardRef<HTMLInputElement, SearchBarProps>(
  (
    {
      text = "Search",
      placeholder,
      icon,
      endAdornment,
      onSearch,
      className,
      inputClassName,
      disabled,
      value,
      defaultValue,
      onChange,
      onKeyDown,
      ...props
    },
    ref
  ) => {
    const inputRef = React.useRef<HTMLInputElement | null>(null)

    // Combine forwarded ref and internal ref
    React.useImperativeHandle(ref, () => inputRef.current as HTMLInputElement)

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === "Enter" && onSearch) {
        onSearch(e.currentTarget.value)
      }
      onKeyDown?.(e)
    }

    const effectivePlaceholder = placeholder ?? text

    return (
      <div
        data-slot="search-bar"
        onClick={() => inputRef.current?.focus()}
        className={cn(
          "flex h-[34px] w-full cursor-text items-center gap-2 rounded-[8px] border border-[#EAEAEA] bg-card px-3 transition-colors focus-within:border-[#7A7979]/60 dark:border-[var(--puffle-border-subtle)] dark:bg-[var(--puffle-field)] dark:focus-within:border-[var(--puffle-border-strong)]",
          disabled && "cursor-default opacity-50",
          className
        )}
      >
        {/* Search Lens Icon: size 18px, color #7A7979 */}
        <div className="flex shrink-0 items-center justify-center text-puffle-muted">
          {icon ?? <SearchIcon className="size-[18px]" />}
        </div>

        {/* Search Input: text size 14px-15px, regular, color #7A7979, spacing 0% */}
        <input
          ref={inputRef}
          type="text"
          data-slot="search-bar-input"
          placeholder={effectivePlaceholder}
          value={value}
          defaultValue={defaultValue}
          onChange={onChange}
          onKeyDown={handleKeyDown}
          disabled={disabled}
          className={cn(
            "w-full flex-1 border-0 bg-transparent p-0 text-body text-puffle placeholder:text-puffle-muted outline-none dark:text-foreground dark:placeholder:text-muted-foreground",
            inputClassName
          )}
          {...props}
        />

        {endAdornment && (
          <div
            data-slot="search-bar-end-adornment"
            className="flex shrink-0 items-center"
            onClick={(e) => e.stopPropagation()}
          >
            {endAdornment}
          </div>
        )}
      </div>
    )
  }
)

SearchBar.displayName = "SearchBar"

export { SearchBar }
