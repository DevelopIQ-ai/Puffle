import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Channel tokens are the one thing in the control plane that is worth stealing,
 * so they are sealed before they are stored: a database dump is then a pile of
 * ciphertext rather than a pile of live slack tokens. AES-256-GCM, one key for
 * the deployment in `PUFFLE_CONFIG_KEY`, authenticated so a tampered row fails
 * to open instead of decrypting to something else.
 *
 * The sealed form is `v1.<iv>.<tag>.<ciphertext>`, all base64url, versioned so
 * a future key rotation can be told apart from this one.
 */
const VERSION = "v1";

export function sealingConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.PUFFLE_CONFIG_KEY);
}

function sealingKey(): Buffer {
  const value = process.env.PUFFLE_CONFIG_KEY;
  if (!value) throw new Error("sealing a secret needs PUFFLE_CONFIG_KEY");
  const key = Buffer.from(value, "base64");
  if (key.length !== 32) {
    throw new Error("PUFFLE_CONFIG_KEY must be 32 bytes of base64 (openssl rand -base64 32)");
  }
  return key;
}

export function seal(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealingKey(), iv);
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return [VERSION, iv, cipher.getAuthTag(), body]
    .map((part) => (typeof part === "string" ? part : part.toString("base64url")))
    .join(".");
}

export function open(sealed: string): string {
  const [version, iv, tag, body] = sealed.split(".");
  if (version !== VERSION || iv === undefined || tag === undefined || body === undefined) {
    throw new Error("sealed value is not in the v1 format");
  }
  const decipher = createDecipheriv("aes-256-gcm", sealingKey(), part(iv));
  decipher.setAuthTag(part(tag));
  return Buffer.concat([decipher.update(part(body)), decipher.final()]).toString("utf8");
}

/** Rejects a non-canonical part, because base64url decoding drops trailing junk. */
function part(value: string): Buffer {
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) {
    throw new Error("sealed value is not in the v1 format");
  }
  return bytes;
}
