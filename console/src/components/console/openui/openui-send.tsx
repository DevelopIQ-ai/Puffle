"use client";

import { createContext, useContext } from "react";

/** A send that may still reach the chat, so sending it again could duplicate it. */
export class UnconfirmedSendError extends Error {
  constructor(message = "This message is not confirmed as delivered yet.") {
    super(message);
    this.name = "UnconfirmedSendError";
  }
}

/** The chat's send for interface blocks; absent where the chat takes no message. */
const OpenUiSendContext = createContext<((text: string) => Promise<void>) | undefined>(undefined);

export const OpenUiSendProvider = OpenUiSendContext.Provider;

export function useOpenUiSend() {
  return useContext(OpenUiSendContext);
}

/** Whether the chat has moved past this reply, so its forms are closed. */
const OpenUiAnsweredContext = createContext(false);

export const OpenUiAnsweredProvider = OpenUiAnsweredContext.Provider;

export function useOpenUiAnswered() {
  return useContext(OpenUiAnsweredContext);
}
