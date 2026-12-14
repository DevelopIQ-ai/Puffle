import { ApiError } from "@/lib/console-api";

/**
 * `/feedback`: the one slash command the console answers itself rather than
 * handing to the model. Everything after the word is a note to the people who
 * build Puffle, delivered to their Slack channel with a link back to the chat
 * it was typed in, so a member can report what went wrong without leaving the
 * conversation that went wrong.
 */

/** The word that names the command, without its slash. */
export const FEEDBACK_COMMAND = "feedback";

/** What the `/` menu says the command is for. */
export const FEEDBACK_COMMAND_DESCRIPTION = "Send a note about Puffle to the team, with a link to this chat.";

/** One Slack message is the delivery, and a note this long is a conversation. */
export const FEEDBACK_NOTE_LIMIT = 4_000;

export const FEEDBACK_EMPTY_HINT = "Type the note after /feedback, then send.";
export const FEEDBACK_TOO_LONG_HINT = `Feedback is limited to ${FEEDBACK_NOTE_LIMIT} characters.`;
export const FEEDBACK_ATTACHMENT_HINT = "Feedback is text only. Remove the attachment, or send it as an ordinary message.";
export const FEEDBACK_SENT_HINT = "Thanks. Your feedback is with the Puffle team.";
export const FEEDBACK_FAILED_HINT = "Your feedback could not be sent. Try again in a moment.";

/**
 * The note a draft is submitting as feedback, or null when the draft is an
 * ordinary message. The command has to open the draft: `/feedback` further in
 * is somebody naming the command rather than using it, and the empty string is
 * the command with nothing said after it.
 */
export function feedbackNote(text: string): string | null {
  const match = /^\/feedback(?=$|\s)([\s\S]*)$/i.exec(text.trim());
  return match === null ? null : match[1].trim();
}

/** Turns the route's stable refusal codes into copy the composer can show. */
export function feedbackErrorCopy(cause: unknown): string {
  const code = cause instanceof ApiError && typeof cause.details?.error === "string" ? cause.details.error : null;
  switch (code) {
    case "feedback_unavailable": return "Feedback is not configured for this deployment, so the note was not sent.";
    case "feedback_undelivered": return "Slack did not take the note. Try again in a moment.";
    case "empty_note": return FEEDBACK_EMPTY_HINT;
    case "note_too_long": return FEEDBACK_TOO_LONG_HINT;
    default: return FEEDBACK_FAILED_HINT;
  }
}
