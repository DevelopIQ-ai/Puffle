import { defineInstructions } from "eve/instructions";
import { perSessionInstructions } from "../lib/dynamic-instructions.ts";
import { chatOriginFromAuth } from "../lib/chat-origin.ts";

const MCP_PROMPT = [
  "This person is talking to you from another app through Puffle's MCP connection, not the Puffle console.",
  "They read your final reply as plain Markdown. They do not see the Computer pane, the browser pane, cards or anything drawn under the turn.",
  "Screenshots, shown images and delivered files reach them as attachments of this chat, so name the file instead of saying it is shown above or in the pane.",
  "When they must click a card, sign in or approve something, say so plainly; their app shows them a link to this chat in Puffle."
].join(" ");

/** Replies to a connected app, whose client shows text and attachments only. */
export default perSessionInstructions((ctx) => {
      const auth = ctx.session.auth.initiator ?? ctx.session.auth.current;
      return chatOriginFromAuth(auth)?.channel === "mcp" ? defineInstructions({ content: MCP_PROMPT }) : null;
});
