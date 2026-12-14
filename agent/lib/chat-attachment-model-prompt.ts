import type { LanguageModelV4Prompt } from "@ai-sdk/provider";
import { attachmentCapabilitiesForModel, attachmentValidationError } from "@puffle/memory";
import { parseAttachmentReferences, parseDriveFileReferences } from "./file-upload-contract.ts";
import { attachmentManifestPrompt } from "./file-attachment-preparation.ts";
import { attachedFilesInMessage } from "./chat-file-markers.ts";
import type { StoredChatFile } from "./chat-files.ts";

/**
 * Restores PDF bytes in every user turn still present in the model context.
 * When a `locate` callback proves a byte-identical copy exists on the session
 * computer, the matching path manifest is appended so the agent can also use
 * the raw file. A file without a proven copy stays prompt-only and gets an
 * explicit not-on-the-computer note, so the model never hunts for a path the
 * staging step could not provide.
 */

/**
 * Names the attached chat files with no proven computer copy. The model still
 * has their bytes inline, but without this note it cannot tell the file failed
 * to stage and may search the sandbox for a path that does not exist.
 */
function unstagedChatFileNote(files: StoredChatFile[]): string {
  const lines = files.map((file) => `- "${file.filename ?? file.id}" (${file.mediaType}, ${file.bytes} bytes)`);
  return [
    "The following attached chat files are included inline in this message only; they are not present as files on this session computer. Do not search for a filesystem path for them; if the task requires one of them on the computer, tell the user the file could not be staged there.",
    ...lines
  ].join("\n");
}

/**
 * Names the attached chat files whose computer copy is still being written,
 * with the path each copy will land at so the model can check it directly.
 */
function pendingChatFileNote(files: ReadonlyArray<{ file: StoredChatFile; path: string }>): string {
  const lines = files.map(({ file, path }) => `- "${file.filename ?? file.id}" (${file.mediaType}, ${file.bytes} bytes) -> ${path}`);
  return [
    "A copy of each of the following attached chat files is still being written to this session computer at the path shown, so the file may not exist there yet. This is not a staging failure: use the inline bytes in this message, and if the task needs one of them on the computer, check the listed path again shortly.",
    ...lines
  ].join("\n");
}
export async function attachStoredChatFiles(
  prompt: LanguageModelV4Prompt,
  load: (file: StoredChatFile) => Promise<Uint8Array | string | null>,
  locate?: (file: StoredChatFile) => Promise<{ filename: string; mediaType: string; bytes: number; path: string } | { pending: true; path: string } | null>
): Promise<LanguageModelV4Prompt> {
  const hydrated: LanguageModelV4Prompt = [];
  const loaded = new Map<string, string>();
  const located = new Map<string, { filename: string; mediaType: string; bytes: number; path: string } | null>();
  const lookupFailed = new Set<string>();
  const copyPending = new Map<string, string>();
  let changed = false;
  let lastUser = -1;
  prompt.forEach((message, index) => { if (message.role === "user") lastUser = index; });
  for (const [index, message] of prompt.entries()) {
    if (message.role !== "user") {
      hydrated.push(message);
      continue;
    }
    const files = message.content.flatMap((part) => part.type === "text" ? attachedFilesInMessage(part.text) : []);
    if (files.length === 0) {
      hydrated.push(message);
      continue;
    }
    const content = [...message.content];
    const manifest: Array<{ filename: string; mediaType: string; bytes: number; path: string }> = [];
    const unstaged: StoredChatFile[] = [];
    const unavailable: StoredChatFile[] = [];
    const pending: Array<{ file: StoredChatFile; path: string }> = [];
    for (const file of files) {
      let encoded = loaded.get(file.id);
      if (encoded === undefined) {
        const bytes = await load(file);
        if (bytes === null) {
          if (index === lastUser) throw new Error("attached PDF is unavailable in this chat");
          unavailable.push(file);
          continue;
        }
        encoded = typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("base64");
        loaded.set(file.id, encoded);
      }
      content.push({
        type: "file", mediaType: "application/pdf", data: { type: "data", data: encoded },
        ...(file.filename === undefined ? {} : { filename: file.filename })
      });
      if (locate !== undefined) {
        if (!located.has(file.id) && !lookupFailed.has(file.id) && !copyPending.has(file.id)) {
          // A copy lookup must never cost the response: the bytes above are
          // already enough, the path note is only a convenience on top. A
          // lookup that fails, and a copy still being written, are both kept
          // apart from a confirmed absence so the model is not told the file
          // is missing when the outcome is unproven.
          try {
            const result = await locate(file);
            if (result !== null && "pending" in result) copyPending.set(file.id, result.path); else located.set(file.id, result);
          } catch {
            lookupFailed.add(file.id);
          }
        }
        const path = located.get(file.id);
        const pendingPath = copyPending.get(file.id);
        if (path != null) manifest.push(path);
        else if (pendingPath !== undefined) pending.push({ file, path: pendingPath });
        else if (!lookupFailed.has(file.id)) unstaged.push(file);
      }
    }
    const note = attachmentManifestPrompt(manifest);
    if (note.length > 0) content.push({ type: "text", text: note });
    if (unstaged.length > 0) content.push({ type: "text", text: unstagedChatFileNote(unstaged) });
    if (unavailable.length > 0) {
      const names = unavailable.map((file) => file.filename ?? file.id).join(", ");
      content.push({ type: "text", text: `The following chat files from earlier messages are unavailable and are not on this session computer: ${names}` });
    }
    if (pending.length > 0) content.push({ type: "text", text: pendingChatFileNote(pending) });
    hydrated.push({ ...message, content });
    changed = true;
  }
  return changed ? hydrated : prompt;
}

/**
 * Media-reading tools return file parts that later turns would otherwise only
 * see as base64 inside a tool result. The parts are moved into a fresh user
 * message so the served model reads them as real image input, while the tool
 * result keeps its text. `chat_image` hands over the image itself and
 * `chat_video` hands over sampled frames; both are image input to the model.
 */
export function promoteChatMediaToolResults(prompt: LanguageModelV4Prompt, includeImageBytes = true): LanguageModelV4Prompt {
  const mediaTools = new Set(["chat_image", "chat_video"]);
  let lastUser = -1;
  prompt.forEach((message, index) => {
    if (message.role === "user") lastUser = index;
  });
  const images: Array<Extract<LanguageModelV4Prompt[number], { role: "user" }>["content"][number]> = [];
  const contributing = new Set<string>();
  const mapped = prompt.map((message, index) => {
    if (message.role !== "tool" || index <= lastUser) return message;
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== "tool-result" || !mediaTools.has(part.toolName) || part.output.type !== "content") return part;
        const kept = part.output.value.filter((value) => {
          if (value.type !== "file" || !value.mediaType.startsWith("image/")) return true;
          contributing.add(part.toolName);
          images.push(value);
          return false;
        });
        return { ...part, output: { ...part.output, value: kept } };
      })
    };
  });
  if (images.length === 0) return prompt;
  if (!includeImageBytes) return mapped;
  return [...mapped, {
    role: "user",
    content: [
      {
        type: "text",
        text: `Image and video frame bytes from ${[...contributing].join(" and ")} are included in this model request. ` +
          "Inspect pixels if available; use the tool's text when visual input is unavailable."
      },
      ...images
    ]
  }];
}

/**
 * Removes image and file parts the served model cannot read so a chat whose
 * history predates the current model keeps running on the text it has, rather
 * than aborting on an attachment that used to be supported.
 */
export function omitUnreadableAttachments(model: string, prompt: LanguageModelV4Prompt): LanguageModelV4Prompt {
  const acceptsImages = attachmentCapabilitiesForModel(model).mediaTypes.some((mediaType) => mediaType.startsWith("image/"));
  const unreadable = (part: { type?: unknown; mediaType?: unknown }): boolean => {
    if (part.type === "image") return !acceptsImages;
    return part.type === "file" && typeof part.mediaType === "string" && attachmentValidationError(model, part.mediaType) !== null;
  };
  let changed = false;
  const output: LanguageModelV4Prompt = prompt.map((message) => {
    if (message.role === "user") {
      let dropped = 0;
      const content: typeof message.content = message.content.flatMap((part) => {
        if (!unreadable(part)) return [part];
        dropped += 1;
        return [];
      });
      if (dropped === 0) return message;
      changed = true;
      return {
        ...message,
        content: [...content, { type: "text" as const, text: `[${dropped} attachment(s) omitted: this model cannot read that file type]` }]
      };
    }
    if (message.role !== "tool") return message;
    let dropped = 0;
    const content: typeof message.content = message.content.map((part) => {
      if (part.type !== "tool-result" || part.output.type !== "content") return part;
      const value = part.output.value.filter((candidate) => {
        if (!unreadable(candidate)) return true;
        dropped += 1;
        return false;
      });
      return value.length === part.output.value.length ? part : { ...part, output: { ...part.output, value } };
    });
    if (dropped === 0) return message;
    changed = true;
    return { ...message, content };
  });
  return changed ? output : prompt;
}

/** Turns a drive attachment marker into the file's durable Drive identity. */
export function attachDriveFileReferences(prompt: LanguageModelV4Prompt): LanguageModelV4Prompt {
  let changed = false;
  const output: LanguageModelV4Prompt = [];
  for (const message of prompt) {
    if (message.role !== "user") {
      output.push(message);
      continue;
    }
    let messageChanged = false;
    const content = [] as typeof message.content;
    for (const part of message.content) {
      if (part.type !== "text") {
        content.push(part);
        continue;
      }
      const parsed = parseDriveFileReferences(part.text, { merged: true });
      if (parsed.files.length === 0) {
        content.push(part);
        continue;
      }
      const note = [
        "The following attached chat files are stored in the sender's Drive. Use the drives tool to inspect them. For a large or binary file, call the link action and download the signed URL on this session computer; do not search for a staged file path.",
        ...parsed.files.map((file) => `- "${file.filename}" (${file.mediaType}, ${file.bytes} bytes): drive ${file.driveId}, name "${file.name}"`)
      ].join("\n");
      const cleanText = parsed.message.trim();
      content.push({ type: "text", text: cleanText.length > 0 ? `${cleanText}\n\n${note}` : note });
      messageChanged = true;
    }
    output.push(messageChanged ? { ...message, content } : message);
    changed ||= messageChanged;
  }
  return changed ? output : prompt;
}

/** Replaces durable markers with verified metadata, paths and image tool references. */
export async function attachFileAttachmentPaths(
  prompt: LanguageModelV4Prompt,
  load: (id: string) => Promise<{ filename: string; mediaType: string; bytes: number; path: string } | null>
): Promise<LanguageModelV4Prompt> {
  let changed = false;
  const loaded = new Map<string, { filename: string; mediaType: string; bytes: number; path: string }>();
  const output: LanguageModelV4Prompt = [];
  let lastUser = -1;
  prompt.forEach((message, index) => {
    if (message.role === "user") lastUser = index;
  });
  for (const [index, message] of prompt.entries()) {
    if (message.role !== "user") {
      output.push(message);
      continue;
    }
    let messageChanged = false;
    const content = [] as typeof message.content;
    for (const part of message.content) {
      if (part.type !== "text") {
        content.push(part);
        continue;
      }
      const parsed = parseAttachmentReferences(part.text, { merged: true });
      if (parsed.references.length === 0) {
        content.push(part);
        continue;
      }
      const manifest = [] as Array<{ id: string; filename: string; mediaType: string; bytes: number; path: string }>;
      const missing = [] as string[];
      for (const reference of parsed.references) {
        let file = loaded.get(reference.id);
        if (file === undefined) {
          file = await load(reference.id) ?? undefined;
          if (file === undefined) {
            if (index === lastUser) throw new Error("accepted chat file is unavailable");
            missing.push(reference.id);
            continue;
          }
          loaded.set(reference.id, file);
        }
        manifest.push({ ...file, id: reference.id });
      }
      const notes = [] as string[];
      if (manifest.length > 0) notes.push(attachmentManifestPrompt(manifest));
      if (missing.length > 0) notes.push(
        `The following chat files from earlier messages are unavailable and are not on this session computer: ${missing.join(", ")}`
      );
      const cleanText = parsed.message.trim();
      content.push({ type: "text", text: [cleanText, ...notes].filter((text) => text.length > 0).join("\n\n") });
      messageChanged = true;
    }
    output.push(messageChanged ? { ...message, content } : message);
    changed ||= messageChanged;
  }
  return changed ? output : prompt;
}
