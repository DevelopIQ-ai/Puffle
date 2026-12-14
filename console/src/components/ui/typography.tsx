import type { ComponentProps, ElementType } from "react"
import { cn } from "@/lib/utils"

/**
 * The console's type scale, as components, so a heading or a note is named
 * rather than spelled out in classes each time it is used. The sizes live in
 * app/globals.css (`text-page-title`, `text-item-title` and so on), taken from
 * the Setup page; these components only pair a step with its colour.
 */
const styles = {
  page: "text-page-title text-puffle",
  section: "text-section-title text-puffle",
  label: "text-item-title text-puffle",
  body: "text-body text-puffle",
  secondary: "text-body text-puffle-muted",
  subtitle: "text-page-subtitle text-puffle-muted",
  micro: "text-caption text-puffle-muted",
  danger: "text-body text-destructive",
} as const

export type TextTone = keyof typeof styles

function text<T extends ElementType>(tone: TextTone, fallback: T) {
  return function Text({ as, className, ...props }: { as?: ElementType } & ComponentProps<T>) {
    const Tag = (as ?? fallback) as ElementType
    return <Tag className={cn(styles[tone], className)} {...props} />
  }
}

/** The name of the page, e.g. "Automations". */
export const PageTitle = text("page", "h1")
/** The name of a card or a section inside a page, e.g. "Details". */
export const SectionTitle = text("section", "h2")
/** The name of one field or one setting. */
export const FieldLabel = text("label", "h3")
/** Values and anything read as the content itself. */
export const BodyText = text("body", "p")
/** A description, hint or column heading. */
export const MutedText = text("secondary", "p")
/** The line under a page title. */
export const SubtitleText = text("subtitle", "p")
/** The smallest supporting text, such as chart labels. */
export const MicroText = text("micro", "span")
/** Something that failed, in the form's own voice. */
export const ErrorText = text("danger", "p")

export const textStyles = styles
