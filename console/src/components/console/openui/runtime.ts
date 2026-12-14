// The only entry to @openuidev/react-lang; the devtools guard must load first.
import "./disable-devtools";

export {
  action,
  createLibrary,
  defineComponent,
  Renderer,
  tagSchemaId,
  useIsStreaming,
  useTriggerAction
} from "@openuidev/react-lang";
export type { ActionEvent, PromptOptions } from "@openuidev/react-lang";
