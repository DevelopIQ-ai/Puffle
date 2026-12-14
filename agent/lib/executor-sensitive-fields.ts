/**
 * A word in a field's name that says its value is a credential. Read as words
 * rather than as a list of whole field names, because every service spells them
 * differently: `secretAccessKey`, `x-api-key` and `refresh_token` are the same
 * three words in three costumes, and a fixed list of names always misses the
 * fourth.
 */
const CREDENTIAL_WORD = new Set([
  "auth",
  "authorization",
  "bearer",
  "cookie",
  "credential",
  "credentials",
  "key",
  "passphrase",
  "passwd",
  "password",
  "pwd",
  "secret",
  "session",
  "signature",
  "token"
]);

/**
 * A field whose name ends in `key` but means an identifier or a lookup rather
 * than a credential, so blanking it would take away data the model asked for.
 */
const NOT_A_CREDENTIAL = new Set(["idempotencykey", "partitionkey", "sortkey", "primarykey", "foreignkey"]);

/**
 * An ordinary word that happens to end in a credential word, so reading its tail
 * would blank something that was never a credential.
 */
const COINCIDENCE = new Set(["monkey", "donkey", "turnkey", "hockey", "jockey", "lackey", "whiskey"]);

/** A field whose name says its value is a credential, whatever the value looks like. */
export function namesACredential(field: string): boolean {
  const words = field
    // `APIKey` and `AWSSecret` are two words with no lowercase letter to turn
    // on, so the run of capitals is broken before the ordinary boundary.
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((word) => word.length > 0);
  if (NOT_A_CREDENTIAL.has(words.join(""))) return false;
  return words.some((word) => saysCredential(word));
}

/**
 * A service that writes `apikey` or `accesstoken` as one lowercase run has still
 * named a credential, and there is no boundary left to read it by, so the tail of
 * the word is read instead.
 */
function saysCredential(word: string): boolean {
  if (CREDENTIAL_WORD.has(word)) return true;
  if (COINCIDENCE.has(word)) return false;
  for (const credential of CREDENTIAL_WORD) {
    if (credential.length >= 3 && word.length > credential.length && word.endsWith(credential)) return true;
  }
  return false;
}
