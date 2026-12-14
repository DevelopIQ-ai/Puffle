import { defineInstructions } from "eve/instructions";
import { perSessionInstructions } from "../lib/dynamic-instructions.ts";
import { chatOriginFromAuth, consoleChatOriginFromAuth } from "../lib/chat-origin.ts";
import { OPENUI_CONSOLE_PROMPT } from "../lib/openui-prompt.generated.ts";

/** Interface-block instructions for console web chats only. */
export default perSessionInstructions((ctx) => {
  const auth = ctx.session.auth.initiator ?? ctx.session.auth.current;
  return (chatOriginFromAuth(auth) ?? consoleChatOriginFromAuth(auth))?.channel === "web"
        ? defineInstructions({ content: OPENUI_CONSOLE_PROMPT })
        : null;
});
