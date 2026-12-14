"use client";

import { useMemo } from "react";

import type { ProductTourSignpost, ProductTourTarget } from "@/lib/product-tour";
import { useAnchorOnScreen } from "./hooks";
import { TipCallout } from "./tip-callout";
import { TipCard } from "./tip-card";

/**
 * Points the way to the page up next: a tip on its sidebar row, or, where
 * there is no row to point at, like a settings page or a phone with the
 * sidebar tucked away, a card in the corner with a button that opens it. Its
 * X puts it away for the rest of the visit.
 */
export function SignpostTip({ signpost, onClose, onDismiss, onOpen }: {
  signpost: ProductTourSignpost;
  /** Hides it for this visit to the page, as when its row is clicked. */
  onClose: () => void;
  onDismiss: () => void;
  onOpen: () => void;
}) {
  const { id, anchor, title, body, action } = signpost;
  const targets = useMemo<ProductTourTarget[]>(() => [{ anchor, side: "right", align: "center", title, body }], [anchor, body, title]);
  const buttons = { primary: { label: action, opensPage: true, run: onOpen }, dismiss: onDismiss };
  const onSidebar = useAnchorOnScreen(anchor);
  if (onSidebar) {
    return <TipCallout buttons={buttons} canManage id={id} onClose={onClose} stays targets={targets} />;
  }
  return (
    <TipCard
      body={body}
      buttons={buttons}
      id={id}
      onClose={onClose}
      title={title}
    />
  );
}
