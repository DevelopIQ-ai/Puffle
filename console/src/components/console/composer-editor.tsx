"use client";

import { useCallback, useLayoutEffect, useRef, useState, type ClipboardEvent, type ComponentProps, type KeyboardEvent, type RefObject } from "react";
import { createPortal, flushSync } from "react-dom";
import { usePromptInputController, usePromptInputAttachments } from "@/components/ai-elements/prompt-input";
import { readAgentDrag } from "@/lib/agent-drag";
import { agentAlreadyMentionedNotice, agentHandle, agentNameMentioned } from "@/lib/agent-mentions";
import { useToast } from "@/components/ui/toast-indicator";
import type { Agent } from "@/lib/console-api";
import { bindComposerInput, composerNodeText, composerSelection, setComposerSelection, type ComposerInputElement } from "@/lib/composer-input";
import { composerLinks, decorateComposerLinks, type ComposerLink } from "@/lib/composer-links";
import { cn } from "@/lib/utils";
import { AgentMarkFor, useAgentColorOf } from "./agent-mark";
import { useSiteLogo } from "./link-preview";

/** An agent's `@handle` in the draft, drawn as one chip that is deleted whole. */
type ComposerAtom = { element: HTMLElement; agent: Agent };

/** A link's pill shows its site's logo, drawn beside the link's own editable letters. */
function ComposerLinkLogo({ element, url }: ComposerLink) {
  const { src, failed } = useSiteLogo(url);
  useLayoutEffect(() => {
    if (!src) {
      delete element.dataset.logo;
      element.style.removeProperty("--link-logo");
      return;
    }
    let live = true;
    const probe = new Image();
    probe.referrerPolicy = "no-referrer";
    probe.onerror = () => { if (live) failed(src); };
    probe.src = src;
    element.dataset.logo = "";
    element.style.setProperty("--link-logo", `url(${JSON.stringify(src)})`);
    return () => { live = false; };
  }, [element, src, failed]);
  return null;
}

type Props = Omit<ComponentProps<"div">, "onChange" | "onKeyDown" | "ref"> & {
  ref: RefObject<ComposerInputElement | null>;
  agents: readonly Agent[];
  disabled: boolean;
  readOnly: boolean;
  placeholder: string;
  onChange: (event: { currentTarget: ComposerInputElement }) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
};

export function ComposerEditor({ ref, agents, disabled, readOnly, placeholder, onChange, onKeyDown, className, ...props }: Props) {
  const { textInput } = usePromptInputController();
  const attachments = usePromptInputAttachments();
  const { showToast } = useToast();
  const editor = useRef<ComposerInputElement | null>(null);
  const [atoms, setAtoms] = useState<readonly ComposerAtom[]>([]);
  const [links, setLinks] = useState<readonly ComposerLink[]>([]);
  // A pasted link becomes a pill at once, even with nothing typed after it yet.
  const pastedLinks = useRef(false);
  const colorOf = useAgentColorOf();
  const [compositionVersion, setCompositionVersion] = useState(0);
  const composing = useRef(false);
  const dragSelection = useRef<({ value: string } & ReturnType<typeof composerSelection>) | null>(null);
  const beforeInput = useRef<(event: InputEvent) => void>(() => {});
  const dragEvents = useRef<Record<"dragstart" | "dragover" | "drop", (event: DragEvent) => void>>({ dragstart: () => {}, dragover: () => {}, drop: () => {} });
  const history = useRef({ entries: [{ value: textInput.value, start: 0, end: 0, direction: "none" }], index: 0, typing: false });
  const restoring = useRef(false);
  const current = useRef({ onChange, textInput });
  current.current = { onChange, textInput };
  const bind = useCallback((element: HTMLDivElement | null) => {
    editor.current = element ? bindComposerInput(element) : null;
    ref.current = editor.current;
  }, [ref]);
  const remember = (value: string, typing = false) => {
    if (restoring.current || composing.current) return;
    const state = history.current;
    if (state.entries[state.index].value === value) return;
    const snapshot = { value, ...composerSelection(editor.current!) };
    state.entries.splice(state.index + 1);
    if (typing && state.typing) state.entries[state.index] = snapshot;
    else { state.entries.push(snapshot); state.index += 1; }
    if (state.entries.length > 100) { state.entries.shift(); state.index -= 1; }
    state.typing = typing;
  };
  const sync = (typing = false) => {
    const element = editor.current!;
    remember(element.value, typing);
    current.current.textInput.setInput(element.value);
    if (!composing.current) current.current.onChange({ currentTarget: element });
  };
  const rememberSelection = () => {
    const snapshot = history.current.entries[history.current.index];
    if (snapshot.value === editor.current!.value) Object.assign(snapshot, composerSelection(editor.current!));
  };
  const restore = (event: { preventDefault: () => void }, redo: boolean) => {
    if (disabled || readOnly || composing.current) return;
    event.preventDefault();
    const state = history.current;
    const index = state.index + (redo ? 1 : -1);
    if (!state.entries[index]) return;
    rememberSelection();
    state.index = index;
    state.typing = false;
    const snapshot = state.entries[index];
    restoring.current = true;
    flushSync(() => current.current.textInput.setInput(snapshot.value));
    restoring.current = false;
    setComposerSelection(editor.current!, snapshot.start, snapshot.end, snapshot.direction);
    current.current.onChange({ currentTarget: editor.current! });
  };
  // The box locks for a moment while its draft is saved under a new chat or its
  // access is checked. Locking takes the browser's focus away, and every key
  // typed afterwards would be lost. Give focus back when it unlocks, unless
  // the person has since chosen something else to focus.
  useLayoutEffect(() => {
    const element = editor.current!;
    const document = element.ownerDocument;
    let lostToLock = false;
    const blurred = () => { lostToLock = element.getAttribute("contenteditable") !== "true"; };
    const focused = () => { lostToLock = false; };
    const Observer = document.defaultView?.MutationObserver;
    if (Observer === undefined) return;
    const unlocked = new Observer(() => {
      if (!lostToLock || element.getAttribute("contenteditable") !== "true") return;
      lostToLock = false;
      if (document.activeElement !== null && document.activeElement !== document.body) return;
      element.focus({ preventScroll: true });
      setComposerSelection(element, element.value.length, element.value.length);
    });
    unlocked.observe(element, { attributes: true, attributeFilter: ["contenteditable"] });
    element.addEventListener("blur", blurred);
    element.addEventListener("focus", focused);
    return () => {
      unlocked.disconnect();
      element.removeEventListener("blur", blurred);
      element.removeEventListener("focus", focused);
    };
  }, []);
  useLayoutEffect(() => {
    const element = editor.current!;
    const listener = (event: Event) => beforeInput.current(event as InputEvent);
    element.addEventListener("beforeinput", listener);
    // Mention portals bubble through the DOM editor, not its React event ancestry.
    const removeDragListeners = (["dragstart", "dragover", "drop"] as const).map(type => {
      const listener = (event: DragEvent) => dragEvents.current[type](event);
      element.addEventListener(type, listener);
      return () => element.removeEventListener(type, listener);
    });
    const endDrag = () => { dragSelection.current = null; };
    element.addEventListener("dragend", endDrag);
    return () => {
      element.removeEventListener("beforeinput", listener);
      removeDragListeners.forEach(remove => remove());
      element.removeEventListener("dragend", endDrag);
    };
  }, []);
  useLayoutEffect(() => {
    const element = editor.current!;
    if (composing.current) return;
    const value = textInput.value;
    const changed = element.value !== value;
    if (changed) remember(value);
    const focused = document.activeElement === element;
    const selection = composerSelection(element);
    if (changed) element.textContent = value;
    // Only plain text nodes are decorated. The serialized message remains the runtime's @handle.
    const handles = new Map<string, Agent | null>();
    for (const agent of agents.filter(agent => agent.enabled)) {
      for (const name of new Set([agent.name, ...(agent.legacyName ? [agent.legacyName] : [])])) {
        const handle = `@${agentHandle(name)}`;
        const existing = handles.get(handle);
        handles.set(handle, existing === undefined || existing?.agentId === agent.agentId ? agent : null);
      }
    }
    for (const atom of atoms) {
      if (element.contains(atom.element) && handles.get(atom.element.dataset.mentionValue!)?.agentId !== atom.agent.agentId) {
        atom.element.replaceWith(document.createTextNode(atom.element.dataset.mentionValue!));
      }
    }
    const nextAtoms = atoms.filter(atom => !changed && element.contains(atom.element));
    // A mention or link still being typed stays text until something follows it.
    const settledAtEnd = changed || pastedLinks.current;
    pastedLinks.current = false;
    let decorated = decorateComposerLinks(element, settledAtEnd);
    const walker = document.createTreeWalker(element, element.ownerDocument.defaultView!.NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      if (!node.parentElement?.closest("[data-mention-value], [data-link-url]")) nodes.push(node);
    }
    for (const node of nodes) {
      const text = node.textContent ?? "";
      const found: { start: number; value: string; agent: Agent }[] = [];
      for (const match of text.matchAll(/(^|[\s(])(@[\p{L}\p{N}_-]+)(?=\s|[.,!?;:)]|$)/gu)) {
        const agent = handles.get(match[2]);
        if (agent && (changed || match.index! + match[0].length < text.length)) {
          found.push({ start: match.index! + match[1].length, value: match[2], agent });
        }
      }
      if (found.length === 0) continue;
      const fragment = document.createDocumentFragment();
      let previous = 0;
      for (const { start, value, agent } of found) {
        fragment.append(text.slice(previous, start));
        const atom = document.createElement("span");
        atom.contentEditable = "false";
        atom.dataset.mentionValue = value;
        atom.className = "agent-mention";
        atom.dataset.agentId = agent.agentId;
        atom.setAttribute("aria-label", `Agent: ${agent.name}`);
        atom.title = value;
        fragment.append(atom);
        nextAtoms.push({ element: atom, agent });
        previous = start + value.length;
      }
      fragment.append(text.slice(previous));
      node.replaceWith(fragment);
      decorated = true;
    }
    if (decorated || nextAtoms.length !== atoms.length) setAtoms(nextAtoms);
    const nextLinks = composerLinks(element);
    if (nextLinks.length !== links.length || nextLinks.some((link, index) => link.element !== links[index].element || link.url !== links[index].url)) setLinks(nextLinks);
    if (focused && (changed || decorated)) setComposerSelection(element, selection.start, selection.end, selection.direction);
  }, [textInput.value, agents, compositionVersion]);
  // Each chip is tinted in its agent's colour.
  useLayoutEffect(() => {
    for (const atom of atoms) atom.element.style.setProperty("--agent-fill", colorOf(atom.agent.agentId, atom.agent));
  }, [atoms, colorOf]);

  const deleteAtom = (event: { preventDefault: () => void }, backward: boolean) => {
    if (disabled || readOnly || composing.current) return;
    const element = editor.current!;
    const { start, end } = composerSelection(element);
    if (start !== end) return;
    for (const node of element.querySelectorAll<HTMLElement>("[data-mention-value]")) {
      const range = element.ownerDocument.createRange();
      range.selectNodeContents(element);
      range.setEndBefore(node);
      const offset = composerNodeText(range.cloneContents()).length;
      const size = node.dataset.mentionValue!.length;
      if (backward ? start === offset + size || (start === offset + size + 1 && element.value[offset + size] === " ") : start === offset) {
        event.preventDefault();
        rememberSelection();
        setComposerSelection(element, offset, backward ? start : offset + size);
        const selection = element.ownerDocument.getSelection();
        selection?.getRangeAt(0).deleteContents();
        selection?.collapseToStart();
        sync();
        return;
      }
    }
  };
  beforeInput.current = event => {
    if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
      restore(event, event.inputType === "historyRedo");
      return;
    }
    rememberSelection();
    if (editor.current!.selectionStart !== editor.current!.selectionEnd) history.current.typing = false;
    if (event.inputType === "deleteContentBackward" || event.inputType === "deleteContentForward") {
      deleteAtom(event, event.inputType === "deleteContentBackward");
    }
  };
  const paste = (event: ClipboardEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (disabled || readOnly) return;
    const files = Array.from(event.clipboardData.files);
    if (files.length > 0) attachments.add(files);
    else {
      pastedLinks.current = true;
      document.execCommand("insertText", false, event.clipboardData.getData("text/plain"));
      sync();
    }
  };
  dragEvents.current = {
    dragstart: event => {
      const element = editor.current!;
      const selection = composerSelection(element);
      if (disabled || readOnly || !event.dataTransfer || selection.start === selection.end) return;
      dragSelection.current = { value: element.value, ...selection };
      rememberSelection();
      event.dataTransfer.setData("text/plain", element.value.slice(selection.start, selection.end));
      event.dataTransfer.effectAllowed = "copyMove";
    },
    dragover: event => {
      if (disabled || readOnly || !event.dataTransfer || event.dataTransfer.types.includes("Files") || !event.dataTransfer.types.includes("text/plain")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = dragSelection.current && !event.ctrlKey && !event.altKey ? "move" : "copy";
    },
    drop: event => {
      if (!event.dataTransfer || event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      if (disabled || readOnly) return;
      const agent = readAgentDrag(event.dataTransfer);
      if (agent !== null && agentNameMentioned(agent.name, editor.current!.value, agent.legacyName)) {
        dragSelection.current = null;
        showToast(agentAlreadyMentionedNotice(agent.name), "info");
        return;
      }
      const text = agent === null ? event.dataTransfer.getData("text/plain") : `@${agentHandle(agent.name)} `;
      if (!text) return;
      const element = editor.current!;
      const source = dragSelection.current;
      dragSelection.current = null;
      if (source && source.value !== element.value) return;
      if (!source) rememberSelection();
      element.focus();
      const caret = element.ownerDocument.caretPositionFromPoint?.(event.clientX, event.clientY);
      const range = caret ? null : element.ownerDocument.caretRangeFromPoint?.(event.clientX, event.clientY);
      const node = caret?.offsetNode ?? range?.startContainer;
      if (!node || !element.contains(node)) return;
      element.ownerDocument.getSelection()?.setPosition(node, caret?.offset ?? range!.startOffset);
      const target = composerSelection(element).start;
      setComposerSelection(element, target);
      if (source) {
        const moving = !event.ctrlKey && !event.altKey;
        if (moving && target >= source.start && target <= source.end) return;
        const offset = moving && target > source.end ? target - (source.end - source.start) : target;
        const value = moving ? source.value.slice(0, source.start) + source.value.slice(source.end) : source.value;
        flushSync(() => current.current.textInput.setInput(value.slice(0, offset) + text + value.slice(offset)));
        setComposerSelection(element, offset + text.length);
        rememberSelection();
        sync();
        return;
      }
      // A mention needs a space before it to become a chip.
      document.execCommand("insertText", false, agent !== null && /\S$/.test(element.value.slice(0, target)) ? ` ${text}` : text);
      sync();
    }
  };
  return <>
    {atoms.map((atom) => createPortal(<><AgentMarkFor agentId={atom.agent.agentId} agent={atom.agent} className="size-[1.15em]" /><span>{atom.agent.name}</span></>, atom.element))}
    {links.map((link, index) => <ComposerLinkLogo key={index} {...link} />)}
    <input type="hidden" name="message" value={textInput.value} />
    <div {...props} ref={bind} contentEditable={!disabled && !readOnly} suppressContentEditableWarning
      role="textbox" aria-label="Message" aria-multiline="true" aria-disabled={disabled} aria-readonly={readOnly}
      data-slot="input-group-control" data-placeholder={placeholder} data-empty={textInput.value.length === 0}
      className={cn("composer-editor max-h-48 min-h-13 w-full overflow-y-auto bg-transparent px-4 pt-2 pb-4 text-base leading-6 outline-none md:text-sm", className)}
      onInput={event => sync((event.nativeEvent as InputEvent).inputType === "insertText" && (event.nativeEvent as InputEvent).data?.length === 1)} onPaste={paste}
      onPointerDown={() => { history.current.typing = false; }}
      onCopy={event => {
        const selection = document.getSelection();
        if (!selection?.rangeCount || !editor.current?.contains(selection.anchorNode) || !editor.current.contains(selection.focusNode)) return;
        event.preventDefault();
        event.clipboardData.setData("text/plain", composerNodeText(selection.getRangeAt(0).cloneContents()));
      }}
      onCut={event => {
        if (disabled || readOnly) return;
        const selection = document.getSelection();
        if (!selection?.rangeCount || !editor.current?.contains(selection.anchorNode) || !editor.current.contains(selection.focusNode)) return;
        event.preventDefault();
        event.clipboardData.setData("text/plain", composerNodeText(selection.getRangeAt(0).cloneContents()));
        rememberSelection();
        selection.getRangeAt(0).deleteContents();
        selection.collapseToStart();
        sync();
      }}
      onCompositionStart={() => { rememberSelection(); history.current.typing = false; composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; setCompositionVersion(value => value + 1); sync(); }}
      onKeyDown={event => {
        if (composing.current || event.nativeEvent.isComposing) return;
        if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.key.toLowerCase() === "z" || event.key.toLowerCase() === "y")) {
          restore(event, event.shiftKey || event.key.toLowerCase() === "y");
          return;
        }
        if (event.key.startsWith("Arrow") || event.key === "Home" || event.key === "End") history.current.typing = false;
        onKeyDown(event);
        if (event.defaultPrevented) return;
        if (event.key === "Backspace" || event.key === "Delete") deleteAtom(event, event.key === "Backspace");
        if (event.defaultPrevented) return;
        if (event.key === "Enter") {
          if (event.shiftKey) return;
          event.preventDefault();
          const form = editor.current?.form;
          const submit = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
          if (!submit?.disabled) form?.requestSubmit();
        } else if (event.key === "Backspace" && editor.current?.value === "" && attachments.files.length > 0) {
          event.preventDefault();
          attachments.remove(attachments.files.at(-1)!.id);
        }
      }} />
  </>;
}
