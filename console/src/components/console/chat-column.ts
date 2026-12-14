/** Chat layout column classes; widths and gutters live in globals.css. */

/** The chat pane container the columns measure against. */
export const chatPane = "@container/chat";

export const chatColumn =
  "mx-auto w-full max-w-chat px-[var(--chat-gutter-compact)] @min-[480px]/chat:px-[var(--chat-gutter)]";

/** The composer column, edges matching the reply column. */
export const composerColumn =
  "mx-auto w-full max-w-composer px-[calc(var(--chat-gutter-compact)_+_var(--chat-scroll-gutter))] @min-[480px]/chat:px-[calc(var(--chat-gutter)_+_var(--chat-scroll-gutter))]";

/** Composer card edges for absolutely placed menus and hints. */
export const composerInset =
  "inset-x-[calc(var(--chat-gutter-compact)_+_var(--chat-scroll-gutter))] @min-[480px]/chat:inset-x-[calc(var(--chat-gutter)_+_var(--chat-scroll-gutter))]";
