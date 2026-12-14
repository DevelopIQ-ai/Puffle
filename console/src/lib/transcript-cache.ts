/**
 * Earlier releases kept saved chat history in this IndexedDB database. The
 * chat log replaced that copy, so the console deletes it to remove the chat
 * text it left on this device.
 */
export const RETIRED_TRANSCRIPT_CACHE = "puffle-transcripts-v1";

export function forgetTranscriptCache(
  storage: () => IDBFactory | undefined = () => globalThis.indexedDB
): void {
  try {
    // Reading the storage itself throws in browsers that deny access to it.
    storage()?.deleteDatabase(RETIRED_TRANSCRIPT_CACHE);
  } catch {
    // Storage the browser refuses to open holds no copy to delete.
  }
}
