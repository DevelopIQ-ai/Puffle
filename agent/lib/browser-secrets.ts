import * as memory from "@puffle/memory";
import { secretForms, secretMatcher } from "./secret-forms.ts";
import { savedLoginPasswordValues, type EnvVariableRuntimeScope } from "./org-env-variables.ts";

/**
 * A script on the chat's VM can read anything the page shows it, and the model
 * reads what the script prints. The values the runtime itself holds for this
 * chat are therefore hidden from that text: what the person typed into a
 * private input, and the website passwords saved for them. Screenshots are not
 * redacted here, because no step reads text out of an image. The password-field
 * guard is their protection.
 */
export interface BrowserSecretScope extends EnvVariableRuntimeScope {
  readonly sessionId: string;
  /** The verified principal that owns the chat's private inputs. */
  readonly principalId: string;
}

export interface BrowserOutputRedactor {
  /** True when at least one value is hidden. */
  readonly active: boolean;
  /** One less than the longest form hidden: the most of a value that can sit unmatched at the end of cut text. */
  readonly overlap: number;
  scrub(text: string): string;
}

/** Hides nothing. Used when a lookup of the values is not wanted. */
export const NO_REDACTION: BrowserOutputRedactor = { active: false, overlap: 0, scrub: text => text };

/**
 * The redactor for one chat and person: every private-input value and saved
 * website password, in the raw form and in the forms a script commonly writes
 * a value in (URL-encoded, JSON-escaped, base64, base64url and hex). It rejects
 * when either lookup fails.
 */
export async function browserOutputRedactor(scope: BrowserSecretScope): Promise<BrowserOutputRedactor> {
  /* A lookup that fails stops the script. Hiding fewer values than the runtime
     holds would be the unsafe direction, and nothing has run yet. */
  const [inputs, passwords] = await Promise.all([
    memory.privateInputSecrets(scope.orgId, scope.sessionId, scope.principalId),
    savedLoginPasswordValues(scope)
  ]);
  const forms = secretForms([...inputs, ...passwords]);
  if (forms.length === 0) return NO_REDACTION;
  const matcher = secretMatcher(forms);
  return { active: true, overlap: Math.max(0, (forms[0]?.length ?? 1) - 1), scrub: matcher.scrub };
}

/** The fields of a tool result that carry text the model reads. Everything else passes through untouched. */
const TEXT_FIELDS = ["stdout", "stderr", "message", "modelInstruction", "reason"] as const;
/** Fields that hold a list of text, such as the titles of the windows on a desktop. */
const TEXT_LIST_FIELDS = ["windows"] as const;

/** Output the Harness cut at its byte limit, and the flag that says it did. */
const CUT_FLAGS = { stdout: "stdoutTruncated", stderr: "stderrTruncated" } as const;

/**
 * Returns the result with every text field scrubbed. The input is not changed.
 * Text the Harness cut at its limit can end partway through a value, which no
 * complete match covers, so its last `overlap` characters are dropped after the
 * scrub. That removes any partial value at the cut and loses only the end of
 * text that was already cut.
 */
export function redactBrowserResult<T extends object>(result: T, redactor: BrowserOutputRedactor): T {
  if (!redactor.active) return result;
  const copy = Object.assign({}, result) as Record<string, unknown>;
  for (const field of TEXT_FIELDS) {
    const value = copy[field];
    if (typeof value !== "string") continue;
    const scrubbed = redactor.scrub(value);
    const cutFlag = field === "stdout" || field === "stderr" ? CUT_FLAGS[field] : undefined;
    copy[field] = cutFlag !== undefined && copy[cutFlag] === true && redactor.overlap > 0
      ? scrubbed.slice(0, Math.max(0, scrubbed.length - redactor.overlap))
      : scrubbed;
  }
  for (const field of TEXT_LIST_FIELDS) {
    const value = copy[field];
    if (Array.isArray(value)) copy[field] = value.map(item => typeof item === "string" ? redactor.scrub(item) : item);
  }
  return copy as T;
}
