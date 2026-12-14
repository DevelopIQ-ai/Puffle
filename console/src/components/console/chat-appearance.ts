"use client";

import { createContext, useContext } from "react";

/**
 * How a chat draws its turns. An agent's own conversation reads like a
 * message thread with that agent: its replies and its work sit in bubbles,
 * and the runs it starts by itself are lines in the middle.
 */
export type ChatAppearance = "chat" | "agent";

const ChatAppearanceContext = createContext<ChatAppearance>("chat");

export const ChatAppearanceProvider = ChatAppearanceContext.Provider;

export function useChatAppearance(): ChatAppearance {
  return useContext(ChatAppearanceContext);
}

/**
 * The shape of an agent's reply or work bubble. Its surface is in console.css
 * (`[data-agent-bubble]`: a plain fill in light, the modal's in dark), and the
 * padding leaves room for its 1px edge so a one-line bubble stays 38px tall.
 */
export const AGENT_BUBBLE = "rounded-[20px] px-[13px] py-[7px]";

/** How wide an agent's bubble may grow: the whole column on a phone, 85% of it once there is room. */
export const AGENT_BUBBLE_WIDTH = "max-w-full @min-[640px]/chat:max-w-[85%]";

/** The space between a transcript's rows; an agent's thread sits its messages closer together. */
export const ROW_SPACING: Record<ChatAppearance, { gap: string; pad: string }> = {
  chat: { gap: "gap-6", pad: "pb-6" },
  agent: { gap: "gap-3", pad: "pb-3" },
};
