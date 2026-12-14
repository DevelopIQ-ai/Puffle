"use client";

import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { ChatStatus, FileUIPart, SourceDocumentUIPart } from "ai";
import { ArrowUpIcon, ImageIcon, MonitorIcon, PlusIcon, StopIcon, XIcon } from "@/components/ui/icons";
import { nanoid } from "nanoid";
import type {
  ChangeEvent,
  ChangeEventHandler,
  ClipboardEventHandler,
  ComponentProps,
  FormEvent,
  FormEventHandler,
  HTMLAttributes,
  KeyboardEventHandler,
  PropsWithChildren,
  ReactNode,
  RefObject,
} from "react";
import {
  Children,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

// ============================================================================
// Helpers
// ============================================================================

const convertBlobUrlToDataUrl = async (url: string): Promise<string | null> => {
  try {
    const response = await fetch(url);
    const blob = await response.blob();
    // FileReader uses callback-based API, wrapping in Promise is necessary
    // oxlint-disable-next-line eslint-plugin-promise(avoid-new)
    return new Promise((resolve) => {
      const reader = new FileReader();
      // oxlint-disable-next-line eslint-plugin-unicorn(prefer-add-event-listener)
      reader.onloadend = () => resolve(reader.result as string);
      // oxlint-disable-next-line eslint-plugin-unicorn(prefer-add-event-listener)
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
};

const captureScreenshot = async (): Promise<File | null> => {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices?.getDisplayMedia
  ) {
    return null;
  }

  let stream: MediaStream | null = null;
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;

  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      audio: false,
      video: true,
    });

    video.srcObject = stream;

    // Video element uses callback-based API, wrapping in Promise is necessary
    // oxlint-disable-next-line eslint-plugin-promise(avoid-new)
    await new Promise<void>((resolve, reject) => {
      // oxlint-disable-next-line eslint-plugin-unicorn(prefer-add-event-listener)
      video.onloadedmetadata = () => resolve();
      // oxlint-disable-next-line eslint-plugin-unicorn(prefer-add-event-listener)
      video.onerror = () => reject(new Error("Failed to load screen stream"));
    });

    await video.play();

    const width = video.videoWidth;
    const height = video.videoHeight;
    if (!width || !height) {
      return null;
    }

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) {
      return null;
    }

    context.drawImage(video, 0, 0, width, height);
    // canvas.toBlob uses callback-based API, wrapping in Promise is necessary
    // oxlint-disable-next-line eslint-plugin-promise(avoid-new)
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, "image/png");
    });
    if (!blob) {
      return null;
    }

    const timestamp = new Date()
      .toISOString()
      .replaceAll(/[:.]/g, "-")
      .replace("T", "_")
      .replace("Z", "");

    return new File([blob], `screenshot-${timestamp}.png`, {
      lastModified: Date.now(),
      type: "image/png",
    });
  } finally {
    if (stream) {
      for (const track of stream.getTracks()) {
        track.stop();
      }
    }
    video.pause();
    video.srcObject = null;
  }
};

// ============================================================================
// Provider Context & Types
// ============================================================================

export interface AttachmentsContext {
  files: (FileUIPart & { id: string; managed?: boolean })[];
  sourceFile?: (id: string) => File | undefined;
  add: (
    files: File[] | FileList,
    options?: { maxFiles?: number; onOverflow?: () => void }
  ) => void;
  /**
   * Opt-in managed attach: mints ids and preview object URLs immediately and
   * returns the adopted entries so the caller can register background work
   * for exactly those. Files past `maxFiles` are not adopted.
   */
  addManaged?: (
    files: readonly File[],
    options?: { maxFiles?: number; onOverflow?: () => void }
  ) => readonly { id: string; file: File; url: string }[];
  remove: (id: string) => void;
  /**
   * Removes an attachment without revoking its object URL: the caller is
   * moving preview ownership somewhere else, not discarding the image.
   */
  detach?: (id: string) => void;
  clear: () => void;
  openFileDialog: () => void;
  fileInputRef: RefObject<HTMLInputElement | null>;
}

export interface TextInputContext {
  value: string;
  setInput: (v: string) => void;
  clear: () => void;
}

export interface PromptInputControllerProps {
  textInput: TextInputContext;
  attachments: AttachmentsContext;
  /** INTERNAL: Allows PromptInput to register its file textInput + "open" callback */
  __registerFileInput: (
    ref: RefObject<HTMLInputElement | null>,
    open: () => void
  ) => void;
}

const PromptInputController = createContext<PromptInputControllerProps | null>(
  null
);
const ProviderAttachmentsContext = createContext<AttachmentsContext | null>(
  null
);

export const usePromptInputController = () => {
  const ctx = useContext(PromptInputController);
  if (!ctx) {
    throw new Error(
      "Wrap your component inside <PromptInputProvider> to use usePromptInputController()."
    );
  }
  return ctx;
};

// Optional variants (do NOT throw). Useful for dual-mode components.
const useOptionalPromptInputController = () =>
  useContext(PromptInputController);

export const useProviderAttachments = () => {
  const ctx = useContext(ProviderAttachmentsContext);
  if (!ctx) {
    throw new Error(
      "Wrap your component inside <PromptInputProvider> to use useProviderAttachments()."
    );
  }
  return ctx;
};

const useOptionalProviderAttachments = () =>
  useContext(ProviderAttachmentsContext);

export type PromptInputProviderProps = PropsWithChildren<{
  initialInput?: string;
}>;

/**
 * Optional global provider that lifts PromptInput state outside of PromptInput.
 * If you don't use it, PromptInput stays fully self-managed.
 */
export const PromptInputProvider = ({
  initialInput: initialTextInput = "",
  children,
}: PromptInputProviderProps) => {
  // ----- textInput state
  const [textInput, setTextInput] = useState(initialTextInput);
  const clearInput = useCallback(() => setTextInput(""), []);

  // ----- attachments state (global when wrapped)
  const [attachmentFiles, setAttachmentFiles] = useState<
    (FileUIPart & { id: string; managed?: boolean })[]
  >([]);
  const sourceFiles = useRef(new Map<string, File>());
  const sourceFile = useCallback((id: string) => sourceFiles.current.get(id), []);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // oxlint-disable-next-line eslint(no-empty-function)
  const openRef = useRef<() => void>(() => { });

  const add = useCallback<AttachmentsContext["add"]>((files, options) => {
    const incoming = [...files];
    if (incoming.length === 0) {
      return;
    }

    setAttachmentFiles((prev) => {
      // Capped against the list being appended to, so two additions racing on
      // the same state cannot together exceed the limit.
      const limit = options?.maxFiles;
      const capped =
        limit === undefined
          ? incoming
          : incoming.slice(0, Math.max(0, limit - prev.length));
      if (capped.length < incoming.length) {
        queueMicrotask(() => {
          options?.onOverflow?.();
        });
      }
      return [
        ...prev,
        ...capped.map((file) => {
          const id = nanoid();
          sourceFiles.current.set(id, file);
          return {
            filename: file.name,
            id,
            mediaType: file.type,
            type: "file" as const,
            url: URL.createObjectURL(file),
          };
        }),
      ];
    });
  }, []);

  const remove = useCallback((id: string) => {
    setAttachmentFiles((prev) => {
      const found = prev.find((f) => f.id === id);
      if (found?.url) {
        URL.revokeObjectURL(found.url);
      }
      sourceFiles.current.delete(id);
      return prev.filter((f) => f.id !== id);
    });
  }, []);

  const detach = useCallback((id: string) => {
    // Same bookkeeping as remove, but the object URL survives: a send that
    // captured the attachment moves its preview into the outgoing row.
    setAttachmentFiles((prev) => prev.filter((f) => f.id !== id));
    sourceFiles.current.delete(id);
  }, []);

  const addManaged = useCallback<NonNullable<AttachmentsContext["addManaged"]>>(
    (incoming, options) => {
      const limit = options?.maxFiles;
      const capacity =
        limit === undefined
          ? incoming.length
          : Math.max(0, limit - sourceFiles.current.size);
      const adopted = incoming.slice(0, capacity);
      if (adopted.length < incoming.length) {
        queueMicrotask(() => {
          options?.onOverflow?.();
        });
      }
      if (adopted.length === 0) {
        return [];
      }
      const entries = adopted.map((file) => {
        const id = nanoid();
        sourceFiles.current.set(id, file);
        return {
          file,
          id,
          url: URL.createObjectURL(file),
        };
      });
      setAttachmentFiles((prev) => [
        ...prev,
        ...entries.map(({ file, id, url }) => ({
          filename: file.name,
          id,
          managed: true,
          mediaType: file.type,
          type: "file" as const,
          url,
        })),
      ]);
      return entries;
    },
    []
  );

  const clear = useCallback(() => {
    setAttachmentFiles((prev) => {
      for (const f of prev) {
        if (f.url) {
          URL.revokeObjectURL(f.url);
        }
      }
      sourceFiles.current.clear();
      return [];
    });
  }, []);

  // Keep a ref to attachments for cleanup on unmount (avoids stale closure)
  const attachmentsRef = useRef(attachmentFiles);

  useEffect(() => {
    attachmentsRef.current = attachmentFiles;
  }, [attachmentFiles]);

  // Cleanup blob URLs on unmount to prevent memory leaks
  useEffect(
    () => () => {
      for (const f of attachmentsRef.current) {
        if (f.url) {
          URL.revokeObjectURL(f.url);
        }
      }
    },
    []
  );

  const openFileDialog = useCallback(() => {
    openRef.current?.();
  }, []);

  const attachments = useMemo<AttachmentsContext>(
    () => ({
      add,
      addManaged,
      clear,
      detach,
      fileInputRef,
      files: attachmentFiles,
      openFileDialog,
      remove,
      sourceFile,
    }),
    [attachmentFiles, add, addManaged, detach, remove, clear, openFileDialog, sourceFile]
  );

  const __registerFileInput = useCallback(
    (ref: RefObject<HTMLInputElement | null>, open: () => void) => {
      fileInputRef.current = ref.current;
      openRef.current = open;
    },
    []
  );

  const controller = useMemo<PromptInputControllerProps>(
    () => ({
      __registerFileInput,
      attachments,
      textInput: {
        clear: clearInput,
        setInput: setTextInput,
        value: textInput,
      },
    }),
    [textInput, clearInput, attachments, __registerFileInput]
  );

  return (
    <PromptInputController.Provider value={controller}>
      <ProviderAttachmentsContext.Provider value={attachments}>
        {children}
      </ProviderAttachmentsContext.Provider>
    </PromptInputController.Provider>
  );
};

// ============================================================================
// Component Context & Hooks
// ============================================================================

const LocalAttachmentsContext = createContext<AttachmentsContext | null>(null);

export const usePromptInputAttachments = () => {
  // Prefer local context (inside PromptInput) as it has validation, fall back to provider
  const provider = useOptionalProviderAttachments();
  const local = useContext(LocalAttachmentsContext);
  const context = local ?? provider;
  if (!context) {
    throw new Error(
      "usePromptInputAttachments must be used within a PromptInput or PromptInputProvider"
    );
  }
  return context;
};

// ============================================================================
// Referenced Sources (Local to PromptInput)
// ============================================================================

export interface ReferencedSourcesContext {
  sources: (SourceDocumentUIPart & { id: string })[];
  add: (sources: SourceDocumentUIPart[] | SourceDocumentUIPart) => void;
  remove: (id: string) => void;
  clear: () => void;
}

export const LocalReferencedSourcesContext =
  createContext<ReferencedSourcesContext | null>(null);

export const usePromptInputReferencedSources = () => {
  const ctx = useContext(LocalReferencedSourcesContext);
  if (!ctx) {
    throw new Error(
      "usePromptInputReferencedSources must be used within a LocalReferencedSourcesContext.Provider"
    );
  }
  return ctx;
};

export type PromptInputActionAddAttachmentsProps = ComponentProps<
  typeof DropdownMenuItem
> & {
  label?: string;
};

export const PromptInputActionAddAttachments = ({
  label = "Add photos or files",
  ...props
}: PromptInputActionAddAttachmentsProps) => {
  const attachments = usePromptInputAttachments();

  const handleSelect = useCallback(
    (e: Event) => {
      e.preventDefault();
      attachments.openFileDialog();
    },
    [attachments]
  );

  return (
    <DropdownMenuItem {...props} onSelect={handleSelect}>
      <ImageIcon /> {label}
    </DropdownMenuItem>
  );
};

export type PromptInputActionAddScreenshotProps = ComponentProps<
  typeof DropdownMenuItem
> & {
  label?: string;
};

export const PromptInputActionAddScreenshot = ({
  label = "Take screenshot",
  onSelect,
  ...props
}: PromptInputActionAddScreenshotProps) => {
  const attachments = usePromptInputAttachments();

  const handleSelect = useCallback(
    async (event: Event) => {
      onSelect?.(event);
      if (event.defaultPrevented) {
        return;
      }

      try {
        const screenshot = await captureScreenshot();
        if (screenshot) {
          attachments.add([screenshot]);
        }
      } catch (error) {
        if (
          error instanceof DOMException &&
          (error.name === "NotAllowedError" || error.name === "AbortError")
        ) {
          return;
        }
        throw error;
      }
    },
    [onSelect, attachments]
  );

  return (
    <DropdownMenuItem {...props} onSelect={handleSelect}>
      <MonitorIcon />
      {label}
    </DropdownMenuItem>
  );
};

export interface PromptInputSubmissionTiming {
  readonly submittedAt: number;
  paintExcluded: boolean;
}

export interface PromptInputMessage {
  text: string;
  /** Captured at the form boundary before asynchronous attachment conversion. */
  timing?: PromptInputSubmissionTiming;
  /** The immutable attachment snapshot captured when the form was submitted. */
  files: (FileUIPart & { id: string; managed?: boolean; sourceFile?: File })[];
}

export type PromptInputProps = Omit<
  HTMLAttributes<HTMLFormElement>,
  "onSubmit" | "onError"
> & {
  // e.g., "image/*" or leave undefined for any
  accept?: string;
  multiple?: boolean;
  // When true, accepts drops anywhere on document. Default false (opt-in).
  globalDrop?: boolean;
  /**
   * With globalDrop, where on the page a drop attaches; elsewhere a dropped
   * file is refused rather than opened in the tab. Null accepts nowhere.
   * Defaults to the whole page.
   */
  dropRegion?: () => Element | null;
  /** Whether files are being dragged over the drop region, while globalDrop is on. */
  onGlobalDragChange?: (dragging: boolean) => void;
  // Render a hidden input with given name and keep it in sync for native form posts. Default false.
  syncHiddenInput?: boolean;
  // Minimal constraints
  maxFiles?: number;
  // bytes
  maxFileSize?: number;
  // Rewrites incoming files before they are validated and attached, so a file
  // the consumer can salvage (an oversized image it can downscale) is fixed
  // rather than rejected. Applies to the picker, drops and pastes alike. A file
  // left out of the result is reported as "unprepared" and not attached.
  transformFiles?: (files: File[]) => Promise<File[]>;
  // Opt-in managed image path, provider mode only: accepted image files attach
  // instantly with local previews instead of waiting for transformFiles. The
  // consumer picks which images to manage; the adopted entries are handed back
  // through onManagedAttached so it can register background work for exactly
  // those ids. Anything else keeps the transform-first path.
  managedImages?: (files: File[]) => File[];
  /** Additional file types whose preparation the consumer owns. */
  manageFile?: (file: File) => boolean;
  onManagedAttached?: (entries: readonly { id: string; file: File; url: string }[]) => void;
  // Consumers that manage their own success and retry state can opt out of
  // clearing text, attachments and sources after `onSubmit` resolves.
  clearOnSubmit?: boolean;
  /** Allows an intentional concurrent submit while an earlier one is pending. */
  allowConcurrentSubmit?: (
    event: FormEvent<HTMLFormElement>,
    pendingSubmitters: readonly (HTMLElement | null)[]
  ) => boolean;
  onPendingSubmittersChange?: (submitters: readonly (HTMLElement | null)[]) => void;
  /** Includes attachment preparation before the consumer's submit callback. */
  onSubmittingChange?: (pending: boolean) => void;
  onError?: (err: {
    code: "max_files" | "max_file_size" | "accept" | "unprepared" | "folder";
    message: string;
  }) => void;
  onSubmit: (
    message: PromptInputMessage,
    event: FormEvent<HTMLFormElement>
  ) => void | Promise<void>;
};

/** Marks a drag that started in this page, so a page-wide drop never takes it for incoming files. */
const PAGE_DRAG_TYPE = "application/x-puffle-page-drag";

/**
 * What the page-wide drop listeners made of each drag event. A hidden chat
 * still delivering in the background keeps its composer, and so its
 * listener, mounted: every listener cancels the event, so a cancelled event
 * means another drop target owns it only when no listener here says so, and
 * one that accepted it is never overruled by one that refused it.
 */
const pageDropVerdicts = new WeakMap<Event, "accepted" | "refused">();

/** The dropped files, without folders: a folder arrives as an empty file that cannot be read. */
function droppedFiles(data: DataTransfer): { files: File[]; folders: number } {
  const entries = Array.from(data.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.webkitGetAsEntry?.() ?? null);
  const files = Array.from(data.files).filter((_, index) => entries[index]?.isDirectory !== true);
  return { files, folders: data.files.length - files.length };
}

/**
 * Runs the consumer's transform, reporting any file it left behind. A transform
 * that throws prepares nothing: attaching the untransformed originals would
 * smuggle in exactly the files the consumer meant to rewrite.
 */
async function prepare(
  source: File[],
  transformFiles: PromptInputProps["transformFiles"],
  onError: PromptInputProps["onError"] | undefined
): Promise<File[]> {
  if (!transformFiles) {
    return source;
  }
  let incoming: File[];
  try {
    incoming = await transformFiles(source);
  } catch {
    incoming = [];
  }
  if (incoming.length < source.length) {
    onError?.({
      code: "unprepared",
      message: "A file could not be prepared for attaching.",
    });
  }
  return incoming;
}

export const PromptInput = ({
  className,
  accept,
  multiple,
  globalDrop,
  dropRegion,
  onGlobalDragChange,
  syncHiddenInput,
  maxFiles,
  maxFileSize,
  transformFiles,
  managedImages,
  manageFile,
  onManagedAttached,
  clearOnSubmit = true,
  allowConcurrentSubmit,
  onSubmittingChange,
  onPendingSubmittersChange,
  onError,
  onSubmit,
  children,
  ...props
}: PromptInputProps) => {
  // Try to use a provider controller if present
  const controller = useOptionalPromptInputController();
  const usingProvider = !!controller;

  // Refs
  const inputRef = useRef<HTMLInputElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const pendingSubmissions = useRef(new Set<{ submitter: HTMLElement | null }>());

  // ----- Local attachments (only used when no provider)
  const [items, setItems] = useState<(FileUIPart & { id: string; managed?: boolean })[]>([]);
  const files = usingProvider ? controller.attachments.files : items;

  // ----- Local referenced sources (always local to PromptInput)
  const [referencedSources, setReferencedSources] = useState<
    (SourceDocumentUIPart & { id: string })[]
  >([]);

  // Keep a ref to files for cleanup on unmount (avoids stale closure)
  const filesRef = useRef(files);

  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  const openFileDialogLocal = useCallback(() => {
    inputRef.current?.click();
  }, []);

  const matchesAccept = useCallback(
    (f: File) => {
      if (!accept || accept.trim() === "") {
        return true;
      }

      const patterns = accept
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      return patterns.some((pattern) => {
        if (pattern === "*/*") return true;
        if (pattern.endsWith("/*")) {
          // e.g: image/* -> image/
          const prefix = pattern.slice(0, -1);
          return f.type.startsWith(prefix);
        }
        return f.type === pattern;
      });
    },
    [accept]
  );

  const addLocal = useCallback(
    async (fileList: File[] | FileList) => {
      const source = [...fileList];
      const incoming = await prepare(source, transformFiles, onError);
      const accepted = incoming.filter((f) => matchesAccept(f));
      if (incoming.length && accepted.length === 0) {
        onError?.({
          code: "accept",
          message: "No files match the accepted types.",
        });
        return;
      }
      const withinSize = (f: File) =>
        maxFileSize ? f.size <= maxFileSize : true;
      const sized = accepted.filter(withinSize);
      if (accepted.length > 0 && sized.length === 0) {
        onError?.({
          code: "max_file_size",
          message: "All files exceed the maximum size.",
        });
        return;
      }

      setItems((prev) => {
        const capacity =
          typeof maxFiles === "number"
            ? Math.max(0, maxFiles - prev.length)
            : undefined;
        const capped =
          typeof capacity === "number" ? sized.slice(0, capacity) : sized;
        if (typeof capacity === "number" && sized.length > capacity) {
          queueMicrotask(() => {
            onError?.({
              code: "max_files",
              message: "Too many files. Some were not added.",
            });
          });
        }
        const next: (FileUIPart & { id: string })[] = [];
        for (const file of capped) {
          next.push({
            filename: file.name,
            id: nanoid(),
            mediaType: file.type,
            type: "file",
            url: URL.createObjectURL(file),
          });
        }
        return [...prev, ...next];
      });
    },
    [matchesAccept, maxFiles, maxFileSize, onError, transformFiles]
  );

  const removeLocal = useCallback(
    (id: string) =>
      setItems((prev) => {
        const found = prev.find((file) => file.id === id);
        if (found?.url) {
          URL.revokeObjectURL(found.url);
        }
        return prev.filter((file) => file.id !== id);
      }),
    []
  );

  // Wrapper that validates files before calling provider's add
  const addWithProviderValidation = useCallback(
    async (fileList: File[] | FileList) => {
      const source = [...fileList];
      const managing = managedImages !== undefined && controller?.attachments.addManaged !== undefined;
      const managedSources = managing ? source.filter((f) => f.type.startsWith("image/") || manageFile?.(f)) : [];
      const transformSources = managing
        ? source.filter((f) => !managedSources.includes(f))
        : source;
      const incoming = await prepare(transformSources, transformFiles, onError);
      const candidates = [...incoming, ...managedSources];
      const accepted = candidates.filter((f) => matchesAccept(f));
      if (candidates.length && accepted.length === 0) {
        onError?.({
          code: "accept",
          message: "No files match the accepted types.",
        });
        return;
      }
      const withinSize = (f: File) =>
        maxFileSize ? f.size <= maxFileSize : true;
      const sized = accepted.filter(withinSize);
      if (accepted.length > 0 && sized.length === 0) {
        onError?.({
          code: "max_file_size",
          message: "All files exceed the maximum size.",
        });
        return;
      }

      const managedSet = new Set(managedSources);
      const managed = sized.filter((f) => managedSet.has(f));
      const direct = sized.filter((f) => !managedSet.has(f));
      if (managed.length > 0 && managing) {
        const adopted = controller.attachments.addManaged?.(managedImages(managed), {
          maxFiles,
          onOverflow: () =>
            onError?.({
              code: "max_files",
              message: "Too many files. Some were not added.",
            }),
        }) ?? [];
        // Background work binds only to the ids that actually attached: a file
        // the capacity cap dropped registers nothing.
        onManagedAttached?.(adopted);
      }

      if (direct.length > 0) {
        controller?.attachments.add(direct, {
          maxFiles,
          onOverflow: () =>
            onError?.({
              code: "max_files",
              message: "Too many files. Some were not added.",
            }),
        });
      }
    },
    [matchesAccept, managedImages, manageFile, maxFileSize, maxFiles, onError, onManagedAttached, controller, transformFiles]
  );

  const clearAttachments = useCallback(
    () =>
      usingProvider
        ? controller?.attachments.clear()
        : setItems((prev) => {
          for (const file of prev) {
            if (file.url) {
              URL.revokeObjectURL(file.url);
            }
          }
          return [];
        }),
    [usingProvider, controller]
  );

  const clearReferencedSources = useCallback(
    () => setReferencedSources([]),
    []
  );

  const add = usingProvider ? addWithProviderValidation : addLocal;
  const remove = usingProvider ? controller.attachments.remove : removeLocal;
  const openFileDialog = usingProvider
    ? controller.attachments.openFileDialog
    : openFileDialogLocal;

  const clear = useCallback(() => {
    clearAttachments();
    clearReferencedSources();
  }, [clearAttachments, clearReferencedSources]);

  // Let provider know about our hidden file input so external menus can call openFileDialog()
  useEffect(() => {
    if (!usingProvider) {
      return;
    }
    controller.__registerFileInput(inputRef, () => inputRef.current?.click());
  }, [usingProvider, controller]);

  // Note: File input cannot be programmatically set for security reasons
  // The syncHiddenInput prop is no longer functional
  useEffect(() => {
    if (syncHiddenInput && inputRef.current && files.length === 0) {
      inputRef.current.value = "";
    }
  }, [files, syncHiddenInput]);

  // Attach drop handlers on nearest form and document (opt-in)
  useEffect(() => {
    const form = formRef.current;
    if (!form) {
      return;
    }
    if (globalDrop) {
      // when global drop is on, let the document-level handler own drops
      return;
    }

    const onDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes("Files")) {
        e.preventDefault();
      }
    };
    const onDrop = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes("Files")) {
        e.preventDefault();
      }
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        add(e.dataTransfer.files);
      }
    };
    form.addEventListener("dragover", onDragOver);
    form.addEventListener("drop", onDrop);
    return () => {
      form.removeEventListener("dragover", onDragOver);
      form.removeEventListener("drop", onDrop);
    };
  }, [add, globalDrop]);

  const onGlobalDragChangeRef = useRef(onGlobalDragChange);
  const dropRegionRef = useRef(dropRegion);
  const addRef = useRef(add);
  const onErrorRef = useRef(onError);
  useEffect(() => {
    onGlobalDragChangeRef.current = onGlobalDragChange;
    dropRegionRef.current = dropRegion;
    addRef.current = add;
    onErrorRef.current = onError;
  });

  // Subscribed once per globalDrop: re-subscribing mid-drag would lose the drag's state.
  useEffect(() => {
    if (!globalDrop) {
      return;
    }

    let dragging = false;
    let leaving: ReturnType<typeof setTimeout> | undefined;
    const report = (next: boolean) => {
      clearTimeout(leaving);
      if (next === dragging) return;
      dragging = next;
      onGlobalDragChangeRef.current?.(next);
    };
    const settle = () => report(false);

    // A drag that starts in this page (a picture on its way to another app)
    // carries a mark, so it is never mistaken for files arriving from outside.
    const markPageDrag = (e: DragEvent) => {
      try {
        e.dataTransfer?.setData(PAGE_DRAG_TYPE, "1");
      } catch {
        // A drag without writable data has nothing to mark.
      }
    };
    const outsideFiles = (e: DragEvent) => {
      const types = Array.from(e.dataTransfer?.types ?? []);
      return types.includes("Files") && !types.includes(PAGE_DRAG_TYPE);
    };
    const inRegion = (e: DragEvent) => {
      const region = dropRegionRef.current ? dropRegionRef.current() : document.documentElement;
      return region !== null && e.target instanceof Node && region.contains(e.target);
    };

    // A drop target of its own, such as an upload modal, keeps the drag.
    const ownedElsewhere = (e: DragEvent) => e.defaultPrevented && !pageDropVerdicts.has(e);
    const onDragOver = (e: DragEvent) => {
      if (!outsideFiles(e) || ownedElsewhere(e)) {
        settle();
        return;
      }
      // Outside every region the drop is refused, so the browser cannot open the file in place of the chat.
      e.preventDefault();
      const accepted = inRegion(e);
      if (accepted) {
        pageDropVerdicts.set(e, "accepted");
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      } else if (!pageDropVerdicts.has(e)) {
        pageDropVerdicts.set(e, "refused");
        if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
      }
      report(accepted);
    };
    // Leaving for another element enters it first; a leave with nowhere to go
    // left the window. Some browsers never name the next element, so the
    // hide waits for a dragover that would cancel it.
    const onDragLeave = (e: DragEvent) => {
      if (e.relatedTarget !== null || !dragging) return;
      clearTimeout(leaving);
      leaving = setTimeout(settle, 100);
    };
    const onDrop = (e: DragEvent) => {
      settle();
      if (!outsideFiles(e) || ownedElsewhere(e)) return;
      e.preventDefault();
      // One drop attaches once, to the first composer whose region holds it.
      if (pageDropVerdicts.get(e) === "accepted" || !inRegion(e) || !e.dataTransfer) {
        if (!pageDropVerdicts.has(e)) pageDropVerdicts.set(e, "refused");
        return;
      }
      pageDropVerdicts.set(e, "accepted");
      const { files, folders } = droppedFiles(e.dataTransfer);
      if (folders > 0) {
        onErrorRef.current?.({ code: "folder", message: "Folders cannot be attached." });
      }
      if (files.length > 0) {
        addRef.current(files);
      }
    };

    // No pointer moves during a drag, so one means any drag is over.
    const listeners: [string, (e: DragEvent) => void, boolean][] = [
      ["dragstart", markPageDrag, true],
      ["dragenter", onDragOver, false],
      ["dragover", onDragOver, false],
      ["dragleave", onDragLeave, false],
      ["drop", onDrop, false],
      ["dragend", settle, true],
      ["pointermove", settle, true],
      ["pointerdown", settle, true],
    ];
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") settle();
    };
    for (const [type, listener, capture] of listeners) {
      document.addEventListener(type, listener as EventListener, capture);
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      for (const [type, listener, capture] of listeners) {
        document.removeEventListener(type, listener as EventListener, capture);
      }
      document.removeEventListener("visibilitychange", onVisibilityChange);
      settle();
    };
  }, [globalDrop]);

  useEffect(
    () => () => {
      if (!usingProvider) {
        for (const f of filesRef.current) {
          if (f.url) {
            URL.revokeObjectURL(f.url);
          }
        }
      }
    },
    [usingProvider]
  );

  const handleChange: ChangeEventHandler<HTMLInputElement> = useCallback(
    (event) => {
      if (event.currentTarget.files) {
        add(event.currentTarget.files);
      }
      // Reset input value to allow selecting files that were previously removed
      event.currentTarget.value = "";
    },
    [add]
  );

  const attachmentsCtx = useMemo<AttachmentsContext>(
    () => ({
      add,
      clear: clearAttachments,
      fileInputRef: inputRef,
      files: files.map((item) => ({ ...item, id: item.id })),
      openFileDialog,
      remove,
    }),
    [files, add, remove, clearAttachments, openFileDialog]
  );

  const refsCtx = useMemo<ReferencedSourcesContext>(
    () => ({
      add: (incoming: SourceDocumentUIPart[] | SourceDocumentUIPart) => {
        const array = Array.isArray(incoming) ? incoming : [incoming];
        setReferencedSources((prev) => [
          ...prev,
          ...array.map((s) => ({ ...s, id: nanoid() })),
        ]);
      },
      clear: clearReferencedSources,
      remove: (id: string) => {
        setReferencedSources((prev) => prev.filter((s) => s.id !== id));
      },
      sources: referencedSources,
    }),
    [referencedSources, clearReferencedSources]
  );

  const handleSubmit: FormEventHandler<HTMLFormElement> = useCallback(
    async (event) => {
      const submittedAt = performance.now();
      event.preventDefault();
      const pending = pendingSubmissions.current;
      if (pending.size > 0 && allowConcurrentSubmit?.(
        event, Array.from(pending, ({ submitter }) => submitter)
      ) !== true) return;
      const submission = { submitter: (event.nativeEvent as SubmitEvent).submitter ?? null };
      pending.add(submission);
      onPendingSubmittersChange?.(Array.from(pending, ({ submitter }) => submitter));
      const timing = { submittedAt, paintExcluded: document.visibilityState !== "visible" };
      const onHidden = () => { if (document.visibilityState !== "visible") timing.paintExcluded = true; };
      document.addEventListener("visibilitychange", onHidden);

      const form = event.currentTarget;
      const text = usingProvider
        ? form.querySelector<HTMLInputElement | HTMLTextAreaElement | (HTMLElement & { value: string })>('[data-testid="chat-composer"], textarea[name="message"]')?.value
          ?? controller.textInput.value
        : (() => {
          const formData = new FormData(form);
          return (formData.get("message") as string) || "";
        })();

      // Reset form immediately after capturing text to avoid race condition
      // where user input during async blob conversion would be lost
      if (!usingProvider) {
        form.reset();
      }

      try {
        // A chat replay may replace this form. Keep its captured submission
        // alive until conversion and the consumer have transferred ownership.
        form.dataset.pendingSubmissions = String(pending.size);
        onSubmittingChange?.(true);
        // Convert blob URLs to data URLs asynchronously
        const convertedFiles: PromptInputMessage["files"] = await Promise.all(
          files.map(async (item) => {
            const sourceFile = usingProvider ? controller.attachments.sourceFile?.(item.id) : undefined;
            // A managed image's preview URL is not its payload: the consumer's
            // background work holds the prepared bytes to send.
            if (item.managed === true) {
              return { ...item, ...(sourceFile === undefined ? {} : { sourceFile }) };
            }
            if (item.url?.startsWith("blob:")) {
              const needsNativePayload = item.mediaType?.startsWith("image/") === true
                || item.mediaType === "application/pdf";
              if (!needsNativePayload) {
                return { ...item, ...(sourceFile === undefined ? {} : { sourceFile }) };
              }
              const dataUrl = await convertBlobUrlToDataUrl(item.url);
              // If conversion failed, keep the original blob URL
              return {
                ...item,
                ...(sourceFile === undefined ? {} : { sourceFile }),
                url: dataUrl ?? item.url,
              };
            }
            return { ...item, ...(sourceFile === undefined ? {} : { sourceFile }) };
          })
        );

        const result = onSubmit({ files: convertedFiles, text, timing }, event);

        // Handle both sync and async onSubmit
        if (result instanceof Promise) {
          try {
            await result;
            if (clearOnSubmit) {
              clear();
              if (usingProvider) {
                controller.textInput.clear();
              }
            }
          } catch {
            // Don't clear on error - user may want to retry
          }
        } else {
          // Sync function completed without throwing, clear inputs
          if (clearOnSubmit) {
            clear();
            if (usingProvider) {
              controller.textInput.clear();
            }
          }
        }
      } catch {
        // Don't clear on error - user may want to retry
      } finally {
        document.removeEventListener("visibilitychange", onHidden);
        pending.delete(submission);
        onPendingSubmittersChange?.(Array.from(pending, ({ submitter }) => submitter));
        onSubmittingChange?.(pending.size > 0);
        if (pending.size > 0) form.dataset.pendingSubmissions = String(pending.size);
        else {
          delete form.dataset.pendingSubmissions;
          const Event = form.ownerDocument.defaultView?.Event;
          if (Event !== undefined) form.dispatchEvent(new Event("prompt-input:settled"));
        }
      }
    },
    [usingProvider, controller, files, onSubmit, clear, clearOnSubmit, allowConcurrentSubmit, onPendingSubmittersChange, onSubmittingChange]
  );

  // Render with or without local provider
  const inner = (
    <>
      <input
        accept={accept}
        aria-label="Upload files"
        className="hidden"
        multiple={multiple}
        onChange={handleChange}
        ref={inputRef}
        type="file"
      />
      <form
        className={cn("w-full", className)}
        onSubmit={handleSubmit}
        ref={formRef}
        {...props}
      >
        <InputGroup className="overflow-hidden">{children}</InputGroup>
      </form>
    </>
  );

  const withReferencedSources = (
    <LocalReferencedSourcesContext.Provider value={refsCtx}>
      {inner}
    </LocalReferencedSourcesContext.Provider>
  );

  // Always provide LocalAttachmentsContext so children get validated add function
  return (
    <LocalAttachmentsContext.Provider value={attachmentsCtx}>
      {withReferencedSources}
    </LocalAttachmentsContext.Provider>
  );
};

export type PromptInputBodyProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputBody = ({
  className,
  ...props
}: PromptInputBodyProps) => (
  <div className={cn("contents", className)} {...props} />
);

export type PromptInputTextareaProps = ComponentProps<
  typeof InputGroupTextarea
>;

export const PromptInputTextarea = ({
  onChange,
  onKeyDown,
  className,
  placeholder = "What would you like to know?",
  ...props
}: PromptInputTextareaProps) => {
  const controller = useOptionalPromptInputController();
  const attachments = usePromptInputAttachments();
  const [isComposing, setIsComposing] = useState(false);

  const handleKeyDown: KeyboardEventHandler<HTMLTextAreaElement> = useCallback(
    (e) => {
      // Some browsers clear the native flag before React delivers the final
      // composition keydown. Keep the local composition session authoritative
      // so an IME confirmation can never submit through an external shortcut.
      if (e.key === "Enter" && (isComposing || e.nativeEvent.isComposing)) {
        return;
      }

      // Call the external onKeyDown handler first
      onKeyDown?.(e);

      // If the external handler prevented default, don't run internal logic
      if (e.defaultPrevented) {
        return;
      }

      if (e.key === "Enter") {
        if (e.shiftKey) {
          return;
        }
        e.preventDefault();

        // Check if the submit button is disabled before submitting
        const { form } = e.currentTarget;
        const submitButton = form?.querySelector(
          'button[type="submit"]'
        ) as HTMLButtonElement | null;
        if (submitButton?.disabled) {
          return;
        }

        form?.requestSubmit();
      }

      // Remove last attachment when Backspace is pressed and textarea is empty
      if (
        e.key === "Backspace" &&
        e.currentTarget.value === "" &&
        attachments.files.length > 0
      ) {
        e.preventDefault();
        const lastAttachment = attachments.files.at(-1);
        if (lastAttachment) {
          attachments.remove(lastAttachment.id);
        }
      }
    },
    [onKeyDown, isComposing, attachments]
  );

  const handlePaste: ClipboardEventHandler<HTMLTextAreaElement> = useCallback(
    (event) => {
      const items = event.clipboardData?.items;

      if (!items) {
        return;
      }

      const files: File[] = [];

      for (const item of items) {
        if (item.kind === "file") {
          const file = item.getAsFile();
          if (file) {
            files.push(file);
          }
        }
      }

      if (files.length > 0) {
        event.preventDefault();
        attachments.add(files);
      }
    },
    [attachments]
  );

  const handleCompositionEnd = useCallback(() => setIsComposing(false), []);
  const handleCompositionStart = useCallback(() => setIsComposing(true), []);

  const controlledProps = controller
    ? {
      onChange: (e: ChangeEvent<HTMLTextAreaElement>) => {
        controller.textInput.setInput(e.currentTarget.value);
        onChange?.(e);
      },
      value: controller.textInput.value,
    }
    : {
      onChange,
    };

  return (
    <InputGroupTextarea
      className={cn("field-sizing-content max-h-48 min-h-12", className)}
      name="message"
      onCompositionEnd={handleCompositionEnd}
      onCompositionStart={handleCompositionStart}
      onKeyDown={handleKeyDown}
      onPaste={handlePaste}
      placeholder={placeholder}
      {...props}
      {...controlledProps}
    />
  );
};

export type PromptInputHeaderProps = Omit<
  ComponentProps<typeof InputGroupAddon>,
  "align"
>;

export const PromptInputHeader = ({
  className,
  ...props
}: PromptInputHeaderProps) => (
  <InputGroupAddon
    align="block-end"
    className={cn("order-first flex-wrap gap-1", className)}
    {...props}
  />
);

export type PromptInputFooterProps = Omit<
  ComponentProps<typeof InputGroupAddon>,
  "align"
>;

export const PromptInputFooter = ({
  className,
  ...props
}: PromptInputFooterProps) => (
  <InputGroupAddon
    align="block-end"
    className={cn("justify-between gap-1", className)}
    {...props}
  />
);

export type PromptInputToolsProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputTools = ({
  className,
  ...props
}: PromptInputToolsProps) => (
  <div
    className={cn("flex min-w-0 items-center gap-1", className)}
    {...props}
  />
);

export type PromptInputButtonTooltip =
  | string
  | {
    content: ReactNode;
    shortcut?: string;
    side?: ComponentProps<typeof TooltipContent>["side"];
  };

export type PromptInputButtonProps = ComponentProps<typeof InputGroupButton> & {
  tooltip?: PromptInputButtonTooltip;
};

export const PromptInputButton = ({
  variant = "ghost",
  className,
  size,
  tooltip,
  ...props
}: PromptInputButtonProps) => {
  const newSize =
    size ?? (Children.count(props.children) > 1 ? "sm" : "icon-sm");

  const button = (
    <InputGroupButton
      className={cn(className)}
      size={newSize}
      type="button"
      variant={variant}
      {...props}
    />
  );

  if (!tooltip) {
    return button;
  }

  const tooltipContent =
    typeof tooltip === "string" ? tooltip : tooltip.content;
  const shortcut = typeof tooltip === "string" ? undefined : tooltip.shortcut;
  const side = typeof tooltip === "string" ? "top" : (tooltip.side ?? "top");

  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side={side}>
        {tooltipContent}
        {shortcut && (
          <span className="ml-2 text-muted-foreground">{shortcut}</span>
        )}
      </TooltipContent>
    </Tooltip>
  );
};

export type PromptInputActionMenuProps = ComponentProps<typeof DropdownMenu>;
export const PromptInputActionMenu = (props: PromptInputActionMenuProps) => (
  <DropdownMenu {...props} />
);

export type PromptInputActionMenuTriggerProps = PromptInputButtonProps;

export const PromptInputActionMenuTrigger = ({
  className,
  children,
  ...props
}: PromptInputActionMenuTriggerProps) => (
  <DropdownMenuTrigger asChild>
    <PromptInputButton className={className} {...props}>
      {children ?? <PlusIcon className="size-4" />}
    </PromptInputButton>
  </DropdownMenuTrigger>
);

export type PromptInputActionMenuContentProps = ComponentProps<
  typeof DropdownMenuContent
>;
export const PromptInputActionMenuContent = ({
  className,
  ...props
}: PromptInputActionMenuContentProps) => (
  <DropdownMenuContent align="start" className={cn(className)} {...props} />
);

export type PromptInputActionMenuItemProps = ComponentProps<
  typeof DropdownMenuItem
>;
export const PromptInputActionMenuItem = ({
  className,
  ...props
}: PromptInputActionMenuItemProps) => (
  <DropdownMenuItem className={cn(className)} {...props} />
);

// Note: Actions that perform side-effects (like opening a file dialog)
// are provided in opt-in modules (e.g., prompt-input-attachments).

export type PromptInputSubmitProps = ComponentProps<typeof InputGroupButton> & {
  status?: ChatStatus;
  onStop?: () => void;
};

export const PromptInputSubmit = ({
  className,
  variant = "default",
  size = "icon-sm",
  status,
  onStop,
  onClick,
  children,
  ...props
}: PromptInputSubmitProps) => {
  const controller = useOptionalPromptInputController();
  const hasContent =
    (controller?.textInput.value.trim().length ?? 0) > 0 ||
    (controller?.attachments.files.length ?? 0) > 0;
  const isGenerating = status === "submitted" || status === "streaming";

  let Icon = <ArrowUpIcon className="size-4" />;

  // Thinking and answering are one running turn, so the button keeps the
  // same stop square from send to finish instead of swapping icons midway.
  if (isGenerating) {
    Icon = <StopIcon className="size-4" />;
  } else if (status === "error") {
    Icon = <XIcon className="size-4" />;
  }

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      if (isGenerating && onStop) {
        e.preventDefault();
        onStop();
        return;
      }
      onClick?.(e);
    },
    [isGenerating, onStop, onClick]
  );

  return (
    <InputGroupButton
      aria-label={isGenerating ? "Stop" : "Submit"}
      className={cn(
        "size-8 rounded-sm p-0 transition-colors ",
        isGenerating || hasContent
          ? "!bg-[var(--solid)] !text-[var(--on-solid)] hover:!opacity-90 active:!opacity-80"
          : "bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground",
        className
      )}
      onClick={handleClick}
      size={size}
      type={isGenerating && onStop ? "button" : "submit"}
      variant={variant}
      {...props}
    >
      {children ?? Icon}
    </InputGroupButton>
  );
};

export type PromptInputSelectProps = ComponentProps<typeof Select>;

export const PromptInputSelect = (props: PromptInputSelectProps) => (
  <Select {...props} />
);

export type PromptInputSelectTriggerProps = ComponentProps<
  typeof SelectTrigger
>;

export const PromptInputSelectTrigger = ({
  className,
  ...props
}: PromptInputSelectTriggerProps) => (
  <SelectTrigger
    className={cn(
      "border-none bg-transparent font-medium text-muted-foreground shadow-none transition-colors",
      "hover:bg-accent hover:text-foreground aria-expanded:bg-accent aria-expanded:text-foreground",
      className
    )}
    {...props}
  />
);

export type PromptInputSelectContentProps = ComponentProps<
  typeof SelectContent
>;

export const PromptInputSelectContent = ({
  className,
  ...props
}: PromptInputSelectContentProps) => (
  <SelectContent className={cn(className)} {...props} />
);

export type PromptInputSelectItemProps = ComponentProps<typeof SelectItem>;

export const PromptInputSelectItem = ({
  className,
  ...props
}: PromptInputSelectItemProps) => (
  <SelectItem className={cn(className)} {...props} />
);

export type PromptInputSelectValueProps = ComponentProps<typeof SelectValue>;

export const PromptInputSelectValue = ({
  className,
  ...props
}: PromptInputSelectValueProps) => (
  <SelectValue className={cn(className)} {...props} />
);

export type PromptInputHoverCardProps = ComponentProps<typeof HoverCard>;

export const PromptInputHoverCard = ({
  openDelay = 0,
  closeDelay = 0,
  ...props
}: PromptInputHoverCardProps) => (
  <HoverCard closeDelay={closeDelay} openDelay={openDelay} {...props} />
);

export type PromptInputHoverCardTriggerProps = ComponentProps<
  typeof HoverCardTrigger
>;

export const PromptInputHoverCardTrigger = (
  props: PromptInputHoverCardTriggerProps
) => <HoverCardTrigger {...props} />;

export type PromptInputHoverCardContentProps = ComponentProps<
  typeof HoverCardContent
>;

export const PromptInputHoverCardContent = ({
  align = "start",
  ...props
}: PromptInputHoverCardContentProps) => (
  <HoverCardContent align={align} {...props} />
);

export type PromptInputTabsListProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputTabsList = ({
  className,
  ...props
}: PromptInputTabsListProps) => <div className={cn(className)} {...props} />;

export type PromptInputTabProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputTab = ({
  className,
  ...props
}: PromptInputTabProps) => <div className={cn(className)} {...props} />;

export type PromptInputTabLabelProps = HTMLAttributes<HTMLHeadingElement>;

export const PromptInputTabLabel = ({
  className,
  ...props
}: PromptInputTabLabelProps) => (
  // Content provided via children in props
  // oxlint-disable-next-line eslint-plugin-jsx-a11y(heading-has-content)
  <h3
    className={cn(
      "mb-2 px-3 text-muted-foreground text-chip",
      className
    )}
    {...props}
  />
);

export type PromptInputTabBodyProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputTabBody = ({
  className,
  ...props
}: PromptInputTabBodyProps) => (
  <div className={cn("space-y-1", className)} {...props} />
);

export type PromptInputTabItemProps = HTMLAttributes<HTMLDivElement>;

export const PromptInputTabItem = ({
  className,
  ...props
}: PromptInputTabItemProps) => (
  <div
    className={cn(
      "flex items-center gap-2 px-3 py-2 text-caption hover:bg-accent",
      className
    )}
    {...props}
  />
);

export type PromptInputCommandProps = ComponentProps<typeof Command>;

export const PromptInputCommand = ({
  className,
  ...props
}: PromptInputCommandProps) => <Command className={cn(className)} {...props} />;

export type PromptInputCommandInputProps = ComponentProps<typeof CommandInput>;

export const PromptInputCommandInput = ({
  className,
  ...props
}: PromptInputCommandInputProps) => (
  <CommandInput className={cn(className)} {...props} />
);

export type PromptInputCommandListProps = ComponentProps<typeof CommandList>;

export const PromptInputCommandList = ({
  className,
  ...props
}: PromptInputCommandListProps) => (
  <CommandList className={cn(className)} {...props} />
);

export type PromptInputCommandEmptyProps = ComponentProps<typeof CommandEmpty>;

export const PromptInputCommandEmpty = ({
  className,
  ...props
}: PromptInputCommandEmptyProps) => (
  <CommandEmpty className={cn(className)} {...props} />
);

export type PromptInputCommandGroupProps = ComponentProps<typeof CommandGroup>;

export const PromptInputCommandGroup = ({
  className,
  ...props
}: PromptInputCommandGroupProps) => (
  <CommandGroup className={cn(className)} {...props} />
);

export type PromptInputCommandItemProps = ComponentProps<typeof CommandItem>;

export const PromptInputCommandItem = ({
  className,
  ...props
}: PromptInputCommandItemProps) => (
  <CommandItem className={cn(className)} {...props} />
);

export type PromptInputCommandSeparatorProps = ComponentProps<
  typeof CommandSeparator
>;

export const PromptInputCommandSeparator = ({
  className,
  ...props
}: PromptInputCommandSeparatorProps) => (
  <CommandSeparator className={cn(className)} {...props} />
);
