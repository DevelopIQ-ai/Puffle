"use client";

import { Component, createRef, type ReactNode } from "react";

interface MessageSelectionProps {
  readonly children: ReactNode;
}

interface SelectionSnapshot {
  readonly selection: Selection;
  readonly anchor: { readonly node: Node; readonly offset: number; readonly textOffset: number };
  readonly focus: { readonly node: Node; readonly offset: number; readonly textOffset: number };
  readonly prefix: string;
}

function textBefore(root: HTMLElement, node: Node, offset: number): string {
  const range = root.ownerDocument.createRange();
  range.selectNodeContents(root);
  range.setEnd(node, offset);
  return range.toString();
}

function textPoint(root: HTMLElement, offset: number): { node: Node; offset: number } | null {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (offset <= length) return { node, offset };
    offset -= length;
  }
  return null;
}

// React's pre-mutation snapshot is needed before markdown replaces selected text nodes.
export class MessageSelection extends Component<MessageSelectionProps, Record<string, never>, SelectionSnapshot | null> {
  private readonly root = createRef<HTMLDivElement>();

  override getSnapshotBeforeUpdate(): SelectionSnapshot | null {
    const root = this.root.current;
    const selection = root?.ownerDocument.getSelection();
    if (!root || !selection || selection.isCollapsed || !selection.anchorNode || !selection.focusNode
      || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return null;

    const anchorText = textBefore(root, selection.anchorNode, selection.anchorOffset);
    const focusText = textBefore(root, selection.focusNode, selection.focusOffset);
    if (anchorText.length === focusText.length) return null;
    return {
      selection,
      anchor: { node: selection.anchorNode, offset: selection.anchorOffset, textOffset: anchorText.length },
      focus: { node: selection.focusNode, offset: selection.focusOffset, textOffset: focusText.length },
      prefix: anchorText.length >= focusText.length ? anchorText : focusText
    };
  }

  override componentDidUpdate(
    _previous: Readonly<MessageSelectionProps>,
    _state: Readonly<Record<string, never>>,
    snapshot: SelectionSnapshot | null
  ): void {
    const root = this.root.current;
    if (!root || !snapshot || root.ownerDocument.getSelection() !== snapshot.selection) return;
    if (snapshot.selection.anchorNode === snapshot.anchor.node && snapshot.selection.anchorOffset === snapshot.anchor.offset
      && snapshot.selection.focusNode === snapshot.focus.node && snapshot.selection.focusOffset === snapshot.focus.offset
      && root.contains(snapshot.anchor.node) && root.contains(snapshot.focus.node)) return;

    const anchor = textPoint(root, snapshot.anchor.textOffset);
    const focus = textPoint(root, snapshot.focus.textOffset);
    if (anchor === null || focus === null) return;
    const end = snapshot.anchor.textOffset >= snapshot.focus.textOffset ? anchor : focus;
    if (textBefore(root, end.node, end.offset) !== snapshot.prefix) return;
    snapshot.selection.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
  }

  override render(): ReactNode {
    return <div className="contents" ref={this.root}>{this.props.children}</div>;
  }
}
