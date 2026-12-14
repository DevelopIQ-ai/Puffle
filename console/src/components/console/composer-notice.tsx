"use client";

import type { ReactNode } from "react";
import { Notice, type NoticeAction, type NoticeTone } from "@/components/ui/notice";

export type ComposerNoticeTone = NoticeTone;
export type ComposerNoticeAction = NoticeAction;

/**
 * One message for the member, sitting just above the prompt input: a failed
 * send, a refused attachment, a model that ran out, or a chat that moved on.
 * Every notice can be closed, so none of them can stand in the member's way.
 * It grows upward from the input, so the input and its model picker stay put.
 */
export function ComposerNotice({
  actions,
  children,
  onDismiss,
  tone = "error"
}: {
  actions?: readonly ComposerNoticeAction[];
  children: ReactNode;
  onDismiss: () => void;
  tone?: ComposerNoticeTone;
}) {
  return (
    <Notice actions={actions} className="composer-notice" onDismiss={onDismiss} tone={tone}>
      {children}
    </Notice>
  );
}
