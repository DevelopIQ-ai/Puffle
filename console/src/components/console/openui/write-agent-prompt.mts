import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OPENUI_AGENT_PROMPT_MODULE, openUiAgentPromptModuleSource } from "./agent-prompt.ts";

const target = fileURLToPath(new URL(`../../../../../${OPENUI_AGENT_PROMPT_MODULE}`, import.meta.url));
writeFileSync(target, openUiAgentPromptModuleSource());
console.log(`wrote ${OPENUI_AGENT_PROMPT_MODULE}`);
