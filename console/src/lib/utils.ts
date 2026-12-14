import { clsx, type ClassValue } from "clsx"
import { extendTailwindMerge } from "tailwind-merge"

// The type scale defined in app/globals.css. Registering it tells tailwind-merge
// that `text-item-title` is a size, not a colour, so pairing it with a colour
// such as `text-puffle` keeps both instead of dropping the size.
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ["page-title", "page-subtitle", "section-title", "item-title", "body", "action", "caption", "chip", "chat-heading", "chat"],
    },
  },
})

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
