"use client"

import * as React from "react"
import { CheckIcon, CircleAlertIcon, XIcon } from "@/components/ui/icons"
import { cn } from "@/lib/utils"

export interface ToastMessage {
  id: string
  text: string
  type?: "success" | "error" | "info"
}

interface ToastContextType {
  showToast: (text: string, type?: "success" | "error" | "info") => void
}

const ToastContext = React.createContext<ToastContextType | null>(null)

export function useToast() {
  const context = React.useContext(ToastContext)
  if (!context) {
    return {
      showToast: () => {},
    }
  }
  return context
}

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = React.useState<ToastMessage[]>([])

  const showToast = React.useCallback(
    (text: string, type: "success" | "error" | "info" = "success") => {
      const id = `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`
      setToasts((prev) => [...prev, { id, text, type }])

      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id))
      }, 3000)
    },
    []
  )

  const removeToast = (id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }
  // One value for the provider's life, so showing a toast does not re-render every component that can show one.
  const context = React.useMemo(() => ({ showToast }), [showToast])

  return (
    <ToastContext.Provider value={context}>
      {children}
      {/* Fixed bottom-right toast label indicator */}
      <div
        data-slot="toast-container"
        className="fixed bottom-6 right-6 z-[100] flex flex-col gap-2 pointer-events-none"
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            data-slot="toast-indicator"
            className={cn(
              "pointer-events-auto flex items-center gap-2 rounded-[7px] border px-3.5 py-2 text-action shadow-[var(--puffle-shadow)] transition-all select-none animate-in fade-in-0 slide-in-from-bottom-2 duration-200",
              toast.type === "error"
                ? "border-red-200 bg-red-50 text-red-900 dark:border-red-900/50 dark:bg-red-950/90 dark:text-red-200"
                // In light mode a toast is the primary button's colour, so the
                // console has one dark fill rather than two near-blacks.
                : "border-puffle-fill bg-puffle-fill text-white dark:border-[var(--puffle-border-strong)] dark:bg-[var(--puffle-tray)] dark:text-white"
            )}
          >
            {toast.type === "error" ? (
              <CircleAlertIcon className="size-3.5 shrink-0 text-red-600 dark:text-red-400" />
            ) : (
              <CheckIcon className="size-3.5 shrink-0 text-white" />
            )}
            <span className="text-action text-inherit">{toast.text}</span>
            <button
              type="button"
              onClick={() => removeToast(toast.id)}
              className={cn(
                "ml-1.5 -mr-1 p-0.5 rounded transition-all cursor-pointer",
                toast.type === "error"
                  ? "text-red-700/70 hover:text-red-950 hover:bg-red-100 dark:text-red-300/70 dark:hover:text-red-100 dark:hover:bg-red-900/50"
                  : "text-white/60 hover:text-white hover:bg-white/10"
              )}
              aria-label="Dismiss notification"
            >
              <XIcon className="size-3" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}
