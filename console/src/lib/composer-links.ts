import { composerNodeText } from "./composer-input";
import { httpUrlMatches } from "./link-preview";

const LINK = "[data-link-url]";

/** A link's text in the draft, wrapped only so it can be drawn as a pill. Its letters stay plain, editable text. */
export type ComposerLink = { element: HTMLElement; url: string };

const textAround = (node: ChildNode | null, side: "before" | "after"): string => {
  let text = "";
  for (let sibling = node; sibling?.nodeType === 3; sibling = side === "before" ? sibling.previousSibling : sibling.nextSibling) {
    text = side === "before" ? (sibling.textContent ?? "") + text : text + (sibling.textContent ?? "");
  }
  return text;
};

/** The url a wrapped link still spells, or null once an edit has made it something else. */
function wrappedUrl(element: HTMLElement): string | null {
  const text = composerNodeText(element);
  if (element.querySelector("*") !== null) return null;
  const before = textAround(element.previousSibling, "before");
  const after = textAround(element.nextSibling, "after");
  const match = httpUrlMatches(before + text + after).find(found => found.start === before.length);
  return match !== undefined && match.end === before.length + text.length ? match.url : null;
}

const offsetIn = (root: HTMLElement, node: Node): number => {
  const range = root.ownerDocument.createRange();
  range.selectNodeContents(root);
  range.setEndBefore(node);
  return composerNodeText(range.cloneContents()).length;
};

/**
 * Keeps each link in the draft wrapped exactly around its own text. A link that
 * an edit has broken, or grown into the text beside it, is unwrapped back to
 * plain text, and a new link becomes a pill once something follows it (or at
 * once when `settledAtEnd`, such as after a paste). Returns whether the markup
 * changed, so the caller can put the caret back. A link rebuilt over the text
 * of one just unwrapped was already settled, so it is a pill again at once.
 */
export function decorateComposerLinks(root: HTMLElement, settledAtEnd: boolean): boolean {
  let changed = false;
  const unwrapped: number[] = [];
  for (const element of root.querySelectorAll<HTMLElement>(LINK)) {
    const url = wrappedUrl(element);
    if (url !== null) {
      if (element.dataset.linkUrl !== url) element.dataset.linkUrl = url;
      continue;
    }
    unwrapped.push(offsetIn(root, element));
    const parent = element.parentNode!;
    element.replaceWith(...element.childNodes);
    parent.normalize();
    changed = true;
  }
  const walker = root.ownerDocument.createTreeWalker(root, root.ownerDocument.defaultView!.NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    if (!node.parentElement?.closest(`[data-mention-value], ${LINK}`)) nodes.push(node);
  }
  for (const node of nodes) {
    const text = node.textContent ?? "";
    const at = unwrapped.length > 0 ? offsetIn(root, node) : 0;
    const found = httpUrlMatches(text).filter(match => {
      const tail = text.slice(match.end);
      const settled = settledAtEnd || unwrapped.some(offset => offset >= at + match.start && offset < at + match.end);
      return /^\S*\s/u.test(tail) || (settled && !/\s/u.test(tail));
    });
    if (found.length === 0) continue;
    const fragment = root.ownerDocument.createDocumentFragment();
    let previous = 0;
    for (const match of found) {
      fragment.append(text.slice(previous, match.start));
      const link = root.ownerDocument.createElement("span");
      link.className = "composer-link";
      link.dataset.linkUrl = match.url;
      link.textContent = match.display;
      fragment.append(link);
      previous = match.end;
    }
    fragment.append(text.slice(previous));
    node.replaceWith(fragment);
    changed = true;
  }
  return changed;
}

export function composerLinks(root: HTMLElement): ComposerLink[] {
  return Array.from(root.querySelectorAll<HTMLElement>(LINK), element => ({ element, url: element.dataset.linkUrl! }));
}
