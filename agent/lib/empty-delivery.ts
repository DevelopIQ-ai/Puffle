/**
 * Eve's empty-delivery sentinel. When a turn's whole answer is this marker the
 * harness completes the message as `null` instead of text: the model
 * intentionally delivered nothing, as when a background task wake-up has no
 * new result to report. The constant lives in eve's private
 * `shared/empty-delivery` module and is not a public export, so the wire value
 * is mirrored here. Matches eve's `hasEmptyDeliverySentinel`, which also
 * accepts the HTML-escaped form markdown pipelines can produce.
 */
export function hasEmptyDeliverySentinel(text: string | null | undefined): boolean {
  return text !== null && text !== undefined
    && (text.includes("<eve-empty-delivery/>") || text.includes("&lt;eve-empty-delivery/&gt;"));
}
