import type { MemoryFiles } from "./files";
import { QUARANTINE_DIR } from "./paths";
import { redactSensitiveText } from "./safety";

export class MemoryWriteBlockedError extends Error {
  readonly reason: string;
  readonly quarantinePath: string;
  constructor(message: string, reason: string, quarantinePath: string) {
    super(message);
    this.name = "MemoryWriteBlockedError";
    this.reason = reason;
    this.quarantinePath = quarantinePath;
  }
}

/**
 * Blocked content is quarantined with a reason, never silently dropped.
 * Secret-bearing content is redacted first: raw credentials must never be
 * stored anywhere in the memory tree, quarantine included. Returns the
 * quarantine document path.
 */
export async function quarantine(
  files: MemoryFiles,
  content: string,
  reason: string,
  detail: string,
  now: Date = new Date()
): Promise<string> {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const target = `${QUARANTINE_DIR}/${stamp}-${reason}.md`;
  const preserved = reason === "sensitive-material" ? redactSensitiveText(content, true) : content;
  const body = `---\nquarantined_at: ${now.toISOString()}\nreason: ${reason}\ndetail: ${detail.replace(/\n/g, " ")}\n---\n\n${preserved}\n`;
  await files.write(target, body);
  return target;
}
