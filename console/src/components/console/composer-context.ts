import type { ReactNode } from "react";

/**
 * What a composer is for when it is not an ordinary chat with Puffle, such as
 * an agent's conversation or the chat that creates one. The composer itself
 * looks the same everywhere; only what it asks for and sends differs.
 */
export interface ComposerContext {
  placeholder: string;
  /** Shapes the first message of an empty chat, such as leading a request with what it is for. */
  firstMessage?: (text: string) => string;
  /**
   * What fixes a model failure here, when it is not the person's own chat
   * model: an agent's runs use the model saved on the agent.
   */
  modelAction?: { label: string; onClick: () => void };
}

/**
 * What an empty chat opens on in place of the usual greeting: a heading, and
 * starting points under the composer that send when picked.
 */
export interface ChatOpeningContent {
  heading: ReactNode;
  suggestions?: (send: (text: string) => void) => ReactNode;
}
