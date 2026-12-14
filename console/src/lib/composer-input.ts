/** The text/selection seam shared by the editor, dictation and replay handoff. */
export type ComposerInputElement = HTMLElement & Pick<HTMLTextAreaElement,
  "value" | "selectionStart" | "selectionEnd" | "selectionDirection" | "setSelectionRange" | "disabled" | "form">;

const atomValue = (node: Node): string | undefined => node.nodeType === 1
  ? (node as HTMLElement).dataset.mentionValue : undefined;

export function composerNodeText(node: Node): string {
  const atom = atomValue(node);
  if (atom !== undefined) return atom;
  if (node.nodeType === 3) return (node.textContent ?? "").replace(/\u00a0/gu, " ");
  if (node.nodeName === "BR") {
    const parent = node.parentNode;
    return parent && /^(?:DIV|P)$/u.test(parent.nodeName) && parent.childNodes.length === 1 ? "" : "\n";
  }
  return Array.from(node.childNodes, (child, index) => {
    const block = /^(?:DIV|P)$/u.test(child.nodeName);
    return `${block && index > 0 ? "\n" : ""}${composerNodeText(child)}`;
  }).join("");
}

export function composerSelection(root: HTMLElement): { start: number; end: number; direction: "forward" | "backward" | "none" } {
  const selection = root.ownerDocument.getSelection();
  if (!selection?.rangeCount || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) {
    const end = composerNodeText(root).length;
    return { start: end, end, direction: "none" };
  }
  const offset = (node: Node, at: number) => {
    const range = root.ownerDocument.createRange();
    range.selectNodeContents(root);
    range.setEnd(node, at);
    return composerNodeText(range.cloneContents()).length;
  };
  const anchor = offset(selection.anchorNode!, selection.anchorOffset);
  const focus = offset(selection.focusNode!, selection.focusOffset);
  return { start: Math.min(anchor, focus), end: Math.max(anchor, focus), direction: anchor > focus ? "backward" : "forward" };
}

export function setComposerSelection(root: HTMLElement, start: number, end = start, direction = "forward") {
  const locate = (at: number): [Node, number] => {
    let remaining = Math.max(0, at);
    const visit = (parent: Node): [Node, number] | null => {
      for (const [index, child] of Array.from(parent.childNodes).entries()) {
        if (index > 0 && /^(?:DIV|P)$/u.test(child.nodeName)) {
          if (remaining === 0) return [parent, index];
          remaining -= 1;
        }
        const size = composerNodeText(child).length;
        if (atomValue(child) !== undefined || child.nodeName === "BR") {
          if (remaining === 0) return [parent, index];
          if (remaining <= size) return [parent, index + 1];
        } else if (child.nodeType === 3 && remaining <= size) return [child, remaining];
        else if (child.nodeType !== 3 && remaining <= size) {
          const found = visit(child);
          if (found) return found;
        }
        remaining -= size;
      }
      return null;
    };
    return visit(root) ?? [root, root.childNodes.length];
  };
  const [startNode, startOffset] = locate(start);
  const [endNode, endOffset] = locate(end);
  const selection = root.ownerDocument.getSelection();
  if (direction === "backward") selection?.setBaseAndExtent(endNode, endOffset, startNode, startOffset);
  else selection?.setBaseAndExtent(startNode, startOffset, endNode, endOffset);
}

/** Keep native editor events and DOM identity while exposing canonical handle offsets. */
export function bindComposerInput(root: HTMLDivElement): ComposerInputElement {
  Object.defineProperties(root, {
    value: { configurable: true, get: () => composerNodeText(root) },
    selectionStart: { configurable: true, get: () => composerSelection(root).start },
    selectionEnd: { configurable: true, get: () => composerSelection(root).end },
    selectionDirection: { configurable: true, get: () => composerSelection(root).direction },
    disabled: { configurable: true, get: () => root.getAttribute("aria-disabled") === "true" },
    form: { configurable: true, get: () => root.closest("form") },
    setSelectionRange: { configurable: true, value: (start: number, end: number, direction?: string) => setComposerSelection(root, start, end, direction) }
  });
  return root as unknown as ComposerInputElement;
}
