import { createHash, randomUUID } from "node:crypto";
import { chatComputerCarriesLogins } from "./chat-computer-logins.ts";
import {
  browserLogins,
  browserSiteLogins,
  deleteBrowserLoginIfUnchanged,
  replaceBrowserSiteLoginIfUnchanged,
  saveBrowserLogins,
  sealingConfigured,
  sessionOwnerIdentity,
  type BrowserLogin
} from "@puffle/memory";
import { BROWSER_CHROME_CDP_PORT, BROWSER_CHROME_PROFILE } from "./browser-harness-manifest.mjs";
import { cookieCdp, openVmCookieCdp } from "./browser-cookie-cdp";

/**
 * Carries a person's browser logins from one computer to the next.
 *
 * A session cookie is a live credential, so the stored copy is not on the
 * computer at all, neither on its own disk nor on the durable disk mounted into
 * it: both are readable from inside the machine the model runs in, and no
 * credential belongs anywhere the model can reach. The rows live in the control
 * plane, sealed, beside the other credentials that are opened only in the
 * runtime process. Files and scripts still live on the mounted disk, logins
 * never do.
 *
 * They are stored one row per site rather than one row for everything, because
 * two chats are awake at once often enough: a single row would mean the second
 * one to sleep erases the first one's login, while per-site rows only replace
 * the sites that chat actually used.
 *
 * Chrome-encrypted VM rows use a temporary import file before Chrome opens.
 * Plaintext rows saved from cloud browsers enter running Chrome over a signed,
 * short-lived CDP port opened only by the runtime. Values are never logged,
 * returned to a caller, or shown to the model.
 *
 * Rows are written into the profile with chrome stopped, before it opens, and
 * the schema is read from the database chrome itself made rather than declared
 * here, so a chrome update that changes a column cannot leave us writing
 * yesterday's shape. A row that came out of the profile keeps chrome's own
 * encryption, which on a machine with no keyring, as every one of these is,
 * uses chrome's fixed fallback key and survives the move to another machine.
 *
 * Reading, though, cannot wait for chrome to stop: chrome holds a new login in
 * memory for about half a minute before writing it to the profile, and nothing
 * stops the machine on a schedule we control. So a read asks the running
 * browser what it is serving and takes that over the file where they differ.
 */
const PROFILE_KIND = "profile";
const SITE_KIND = "site";
/**
 * The files one carry uses on the machine, named for that carry alone.
 *
 * Two of a person's turns can let go of the same computer at once, and a shared
 * name would mean one of them deleting the other's handoff halfway through.
 */
function handoff(): { readonly script: string; readonly json: string; readonly db: string } {
  const id = randomUUID();
  return { script: `/tmp/puffle-cookies-${id}.py`, json: `/tmp/puffle-cookies-${id}.json`, db: `/tmp/puffle-cookies-${id}.db` };
}
const COOKIE_PATHS = [`${BROWSER_CHROME_PROFILE}/Default/Network/Cookies`, `${BROWSER_CHROME_PROFILE}/Default/Cookies`];
const TIMEOUT_SECONDS = 120;
/** How long a carried session login is given before it has to be done again. */
export const CARRIED_DAYS = 30;
export const CHROME_EPOCH_OFFSET = 11_644_473_600;
export const COOKIE_SAME_SITE = ["None", "Lax", "Strict"] as const;
const DIGEST_LENGTH = 32;

/** The slice of a computer cookie carrying needs, so a test can stand in for one. */
export interface CookieComputer {
  openPort?(port: number, ttlSeconds: number): Promise<{ url: string; close(): Promise<void> }>;
  readonly files: {
    uploadFile(bytes: Buffer, path: string, timeout?: number): Promise<void>;
    downloadFile(path: string, timeout?: number): Promise<Buffer>;
  };
  readonly shell: {
    executeCommand(
      command: string,
      cwd?: string,
      env?: Record<string, string>,
      timeout?: number
    ): Promise<{ readonly exitCode?: number; readonly result?: string }>;
  };
}

/** Whose logins these are: the verified organization and the chat they came from. */
export interface CookieOwner {
  readonly orgId: string;
  readonly sessionId: string;
}

interface CookiePerson {
  readonly orgId: string;
  readonly principalId: string;
}

function carryingEnabled(): boolean {
  return chatComputerCarriesLogins();
}

/**
 * The person a computer's logins belong to, from the owner row written when the
 * session opened rather than from anything the model or this machine can say. A
 * session with no verified person carries nothing, which is a chat that starts
 * logged out, the way every chat did before this existed.
 */
async function cookiePerson(owner: CookieOwner | null): Promise<CookiePerson | null> {
  if (owner === null || owner.orgId.length === 0 || owner.sessionId.length === 0) return null;
  const identity = await sessionOwnerIdentity(owner.sessionId);
  if (identity === null || identity.tenantId !== owner.orgId) return null;
  const principalId = identity.principalId;
  if (principalId === null || principalId.length === 0) return null;
  return { orgId: owner.orgId, principalId };
}

/** One row per site, named after the site so a later chat replaces only its own. */
export function cookieSiteName(host: string): string {
  const trimmed = host.replace(/^\./, "").toLowerCase();
  if (/^[a-z0-9.-]{1,120}$/.test(trimmed) && !trimmed.includes("..")) return trimmed;
  return `site-${createHash("sha256").update(host).digest("hex").slice(0, DIGEST_LENGTH)}`;
}

/** A cookie row as chrome stores it: column name to value, blobs base64 wrapped. */
export type CookieRow = Record<string, unknown>;

export interface CdpCookie {
  readonly domain: string;
  readonly name: string;
  readonly value: string;
  readonly path: string;
  readonly secure?: boolean;
  readonly httpOnly?: boolean;
  readonly sameSite?: "None" | "Lax" | "Strict";
  readonly expires?: number;
  readonly partitionKey?: string | { readonly topLevelSite: string; readonly hasCrossSiteAncestor?: boolean };
}

/** Convert a saved site row for either browser's CDP cookie store. */
export function toCdpCookie(row: CookieRow): CdpCookie | null {
  const { host_key: domain, name, value, path } = row;
  if (typeof domain !== "string" || typeof name !== "string" || typeof value !== "string" || value.length === 0) return null;
  const expires = typeof row.expires_utc === "number"
    ? row.expires_utc / 1_000_000 - CHROME_EPOCH_OFFSET : 0;
  const now = Date.now() / 1000;
  if (row.is_persistent && expires <= now) return null;
  const site = row.top_frame_site_key;
  const sameSite = COOKIE_SAME_SITE[Number(row.samesite)];
  return {
    domain, name, value, path: typeof path === "string" && path.length > 0 ? path : "/",
    secure: Boolean(row.is_secure), httpOnly: Boolean(row.is_httponly),
    ...(sameSite === undefined ? {} : { sameSite }),
    expires: expires > now ? expires : now + CARRIED_DAYS * 86_400,
    ...(typeof site === "string" && site.length > 0
      ? { partitionKey: { topLevelSite: site, hasCrossSiteAncestor: Boolean(row.has_cross_site_ancestor) } } : {})
  };
}

/** The sealed, person-owned site rows shared by VM and cloud browsers. */
export async function storedBrowserCookieLogins(owner: CookieOwner | null): Promise<readonly BrowserLogin[]> {
  if (!sealingConfigured()) return [];
  const person = await cookiePerson(owner);
  if (person === null) return [];
  return browserSiteLogins(person.orgId, person.principalId);
}

export async function storedBrowserCookieSites(owner: CookieOwner | null): Promise<readonly CookieRow[][]> {
  const sites: CookieRow[][] = [];
  for (const login of await storedBrowserCookieLogins(owner)) {
    try {
      const rows: unknown = JSON.parse(login.login);
      if (Array.isArray(rows)) sites.push(rows as CookieRow[]);
    } catch { /* A corrupt site does not hide the person's other sites. */ }
  }
  return sites;
}

export async function deleteStoredBrowserCookieSite(owner: CookieOwner, site: string, expectedLogin: string): Promise<boolean> {
  if (!sealingConfigured()) return false;
  const person = await cookiePerson(owner);
  return person !== null && await deleteBrowserLoginIfUnchanged(person.orgId, person.principalId, site, expectedLogin);
}

export async function replaceStoredBrowserCookieSite(
  owner: CookieOwner, site: string, expectedLogin: string | null, rows: readonly CookieRow[]
): Promise<boolean> {
  if (!sealingConfigured()) return false;
  const person = await cookiePerson(owner);
  return person !== null && await replaceBrowserSiteLoginIfUnchanged(
    person.orgId, person.principalId, site, expectedLogin, JSON.stringify(rows)
  );
}

export async function storeBrowserCookieSites(owner: CookieOwner | null, sites: Record<string, readonly CookieRow[]>): Promise<void> {
  if (!sealingConfigured()) return;
  const person = await cookiePerson(owner);
  if (person === null) return;
  const grouped = new Map<string, CookieRow[]>();
  for (const [host, rows] of Object.entries(sites)) {
    if (rows.length === 0) continue;
    const site = cookieSiteName(host);
    const saved = grouped.get(site) ?? [];
    saved.push(...rows);
    grouped.set(site, saved);
  }
  const logins: BrowserLogin[] = [...grouped].map(([site, rows]) => ({ kind: SITE_KIND, site, login: JSON.stringify(rows) }));
  if (logins.length > 0) await saveBrowserLogins(person.orgId, person.principalId, logins);
}

const PYTHON = `import base64, hashlib, json, os, shutil, socket, sqlite3, struct, sys, time, urllib.request

COOKIE_PATHS = ${JSON.stringify(COOKIE_PATHS)}
CARRIED_DAYS = ${CARRIED_DAYS}
CDP_PORT = ${BROWSER_CHROME_CDP_PORT}
# chrome counts microseconds from 1601, not seconds from 1970
CHROME_EPOCH_OFFSET = 11644473600
SAMESITE = {"None": 0, "Lax": 1, "Strict": 2}
CRLF = chr(13) + chr(10)


def chrome_time(seconds):
    return int((seconds + CHROME_EPOCH_OFFSET) * 1000000)


def cdp_open():
    # the browser's own target, whose cookie store is every tab's
    answer = urllib.request.urlopen("http://127.0.0.1:%d/json/version" % CDP_PORT, timeout=5).read()
    url = json.loads(answer.decode("utf-8")).get("webSocketDebuggerUrl")
    if not isinstance(url, str) or not url.startswith("ws://"):
        return None
    address, _, path = url[len("ws://"):].partition("/")
    host, _, port = address.partition(":")
    sock = socket.create_connection((host, int(port or "80")), timeout=10)
    sock.settimeout(20)
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    lines = [
        "GET /%s HTTP/1.1" % path,
        "Host: %s" % address,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: %s" % key,
        "Sec-WebSocket-Version: 13",
        "",
        ""
    ]
    sock.sendall(CRLF.join(lines).encode("utf-8"))
    buffered = b""
    while (CRLF + CRLF).encode("ascii") not in buffered:
        chunk = sock.recv(4096)
        if len(chunk) == 0:
            sock.close()
            return None
        buffered += chunk
    head, _, rest = buffered.partition((CRLF + CRLF).encode("ascii"))
    if b"101" not in head.split(CRLF.encode("ascii"))[0]:
        sock.close()
        return None
    return sock, rest


def cdp_send(sock, message):
    payload = json.dumps(message).encode("utf-8")
    mask = os.urandom(4)
    length = len(payload)
    if length < 126:
        header = struct.pack(">BB", 0x81, 0x80 | length)
    elif length < 65536:
        header = struct.pack(">BBH", 0x81, 0x80 | 126, length)
    else:
        header = struct.pack(">BBQ", 0x81, 0x80 | 127, length)
    sock.sendall(header + mask + bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload)))


def cdp_take(sock, buffered, count):
    while len(buffered) < count:
        chunk = sock.recv(65536)
        if len(chunk) == 0:
            return None, buffered
        buffered += chunk
    return buffered[:count], buffered[count:]


def cdp_read(sock, buffered):
    # one devtools answer, which arrives as one or more websocket frames
    message = b""
    while True:
        head, buffered = cdp_take(sock, buffered, 2)
        if head is None:
            return None, buffered
        final = (head[0] & 0x80) != 0
        length = head[1] & 0x7F
        if length == 126:
            size, buffered = cdp_take(sock, buffered, 2)
            if size is None:
                return None, buffered
            length = struct.unpack(">H", size)[0]
        elif length == 127:
            size, buffered = cdp_take(sock, buffered, 8)
            if size is None:
                return None, buffered
            length = struct.unpack(">Q", size)[0]
        body, buffered = cdp_take(sock, buffered, length)
        if body is None:
            return None, buffered
        if head[0] & 0x0F in (0x8, 0x9, 0xA):
            continue
        message += body
        if final:
            return message.decode("utf-8", "replace"), buffered


def cdp_call(method, params=None):
    try:
        opened = cdp_open()
        if opened is None:
            return None
        sock, buffered = opened
        try:
            request = {"id": 1, "method": method}
            if params is not None:
                request["params"] = params
            cdp_send(sock, request)
            ends = time.time() + 20
            while time.time() < ends:
                text, buffered = cdp_read(sock, buffered)
                if text is None:
                    return None
                try:
                    answer = json.loads(text)
                except ValueError:
                    continue
                if answer.get("id") != 1:
                    continue
                return answer.get("result") if "error" not in answer else None
        finally:
            sock.close()
    except Exception:
        return None
    return None


def cdp_cookies():
    # chrome keeps a login in memory for about half a minute before it writes it
    # to the profile, so ask the browser rather than only its last disk write
    result = cdp_call("Storage.getCookies")
    cookies = result.get("cookies") if isinstance(result, dict) else None
    return cookies if isinstance(cookies, list) else []


def existing():
    # both paths can be there at once, because a new profile is seeded at both
    # and chrome then opens whichever one it wants. the one it opened is the one
    # it has been writing to, so the newest file is the live one.
    found = [path for path in COOKIE_PATHS if os.path.exists(path)]
    if len(found) == 0:
        return None
    return max(found, key=os.path.getmtime)


def copy_database(source, target):
    # sqlite's own copy, rather than the file, so anything chrome left in a
    # journal beside the database comes along instead of being cut off
    origin = sqlite3.connect("file:" + source + "?mode=ro", uri=True)
    copy = sqlite3.connect(target)
    with copy:
        origin.backup(copy)
    copy.close()
    origin.close()


def wrap(value):
    if isinstance(value, bytes):
        return {"b64": base64.b64encode(value).decode("ascii")}
    return value


def unwrap(value):
    if isinstance(value, dict) and "b64" in value:
        return base64.b64decode(value["b64"])
    return value


def columns(connection):
    return [row[1] for row in connection.execute("PRAGMA table_info(cookies)")]


def keep(record):
    # a login is usually a session cookie, which chrome writes to the database
    # and then throws away the next time it starts, so carrying one means giving
    # it an end date. the site's own session still expires on the site's terms.
    if record.get("is_persistent") not in (0, None) and record.get("expires_utc") not in (0, None):
        return record
    ends = int((time.time() + CARRIED_DAYS * 86400 + CHROME_EPOCH_OFFSET) * 1000000)
    carried = dict(record)
    carried["is_persistent"] = 1
    carried["has_expires"] = 1
    carried["expires_utc"] = ends
    return carried


def partition(cookie):
    # a partitioned cookie belongs to one top level site, and chrome keeps that
    # site beside it. carrying it without the site would hand the cookie to every
    # site instead of the one it was set under
    held = cookie.get("partitionKey")
    if isinstance(held, str):
        return held, 0
    if isinstance(held, dict):
        site = held.get("topLevelSite")
        crossed = 1 if held.get("hasCrossSiteAncestor") else 0
        return (site if isinstance(site, str) else ""), crossed
    return "", 0


def live_rows(names, cookies):
    # what chrome is serving, in the shape of the table it writes it to. the
    # value is the cookie itself rather than chrome's encrypted copy, which only
    # the file has, and chrome reads a plain value when no encrypted one is
    # beside it
    rows = {}
    now = chrome_time(time.time())
    for index, cookie in enumerate(cookies):
        host = cookie.get("domain")
        name = cookie.get("name")
        value = cookie.get("value")
        path = cookie.get("path")
        if not isinstance(host, str) or host == "" or not isinstance(name, str) or not isinstance(value, str):
            continue
        if not isinstance(path, str) or path == "":
            path = "/"
        expires = cookie.get("expires")
        persistent = isinstance(expires, (int, float)) and expires > 0
        secure = 1 if cookie.get("secure") else 0
        site, crossed = partition(cookie)
        record = {
            "creation_utc": now + index,
            "host_key": host,
            "top_frame_site_key": site,
            "name": name,
            "value": value,
            "encrypted_value": wrap(b""),
            "path": path,
            "expires_utc": chrome_time(expires) if persistent else 0,
            "is_secure": secure,
            "is_httponly": 1 if cookie.get("httpOnly") else 0,
            "last_access_utc": now,
            "has_expires": 1 if persistent else 0,
            "is_persistent": 1 if persistent else 0,
            "priority": 1,
            "samesite": SAMESITE.get(cookie.get("sameSite"), -1),
            "source_scheme": 2 if secure == 1 else 1,
            "source_port": -1,
            "last_update_utc": now,
            "source_type": 0,
            "has_cross_site_ancestor": crossed
        }
        rows[identity(record)] = {column: held for column, held in record.items() if column in names}
    return rows


def identity(record):
    # chrome's partition is the top level site together with whether the cookie
    # was set under a cross site ancestor, so both belong in the identity or two
    # different partitions overwrite each other on the way out
    site = record.get("top_frame_site_key")
    crossed = record.get("has_cross_site_ancestor")
    return (
        record.get("host_key"),
        record.get("name"),
        record.get("path"),
        site if isinstance(site, str) else "",
        1 if crossed else 0
    )


def export(export_path, db_path):
    source = existing()
    if source is None:
        return 0
    # a copy keeps the read off the profile chrome will open next, and carries
    # the schema chrome built so the next machine never has to invent one
    copy_database(source, db_path)
    connection = sqlite3.connect(db_path)
    names = columns(connection)
    stored = {}
    order = []
    for row in connection.execute("SELECT * FROM cookies"):
        record = {name: wrap(value) for name, value in zip(names, row)}
        host = record.get("host_key")
        if not isinstance(host, str) or host == "":
            continue
        key = identity(record)
        if key not in stored:
            order.append(key)
        stored[key] = record
    # the profile is a schema template, not a second credential store. the
    # current site rows below remain the only credentials restored later.
    connection.execute("DELETE FROM cookies")
    connection.commit()
    connection.close()
    # the live store wins where they disagree: it holds this turn's login, and
    # the file holds the one before it
    for key, record in live_rows(set(names), cdp_cookies()).items():
        if key not in stored:
            order.append(key)
        stored[key] = record
    sites = {}
    for key in order:
        sites.setdefault(stored[key]["host_key"], []).append(stored[key])
    with open(export_path, "w") as handle:
        json.dump(sites, handle)
    return 0


def fingerprint():
    # what the profile and the live store look like now, so a turn that changed
    # neither is not read again. the file alone is not enough: a login chrome has
    # not written yet leaves every file exactly as it was
    lines = []
    for path in COOKIE_PATHS + [path + suffix for path in COOKIE_PATHS for suffix in ("-wal", "-journal")]:
        try:
            stat = os.stat(path)
        except OSError:
            continue
        lines.append("%s %d %d" % (path, int(stat.st_mtime), stat.st_size))
    cookies = cdp_cookies()
    if len(cookies) > 0:
        digest = hashlib.sha256()
        for cookie in sorted(
            "%s|%s|%s|%s|%s|%d|%s" % (
                cookie.get("domain"), cookie.get("name"), cookie.get("path"), cookie.get("expires"),
                partition(cookie)[0], partition(cookie)[1],
                hashlib.sha256(str(cookie.get("value")).encode("utf-8")).hexdigest()
            )
            for cookie in cookies
        ):
            digest.update(cookie.encode("utf-8"))
        lines.append("live %d %s" % (len(cookies), digest.hexdigest()))
    print("\\n".join(sorted(lines)))
    return 0


def restore(import_path, db_path):
    with open(import_path) as handle:
        sites = json.load(handle)
    found = existing()
    if found is not None:
        targets = [found]
    else:
        if not os.path.exists(db_path):
            return 0
        # which of the two paths chrome opens is its own decision and it varies
        # by version, so a profile that does not exist yet is seeded at both
        targets = list(COOKIE_PATHS)
        for target in targets:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            shutil.copyfile(db_path, target)
    for target in targets:
        connection = sqlite3.connect(target)
        names = set(columns(connection))
        if found is None:
            # the saved profile supplies Chrome's schema; current site rows
            # alone decide which credentials a new machine receives.
            connection.execute("DELETE FROM cookies")
        for rows in sites.values():
            for original in rows:
                record = keep(original)
                kept = [name for name in record if name in names]
                if len(kept) == 0:
                    continue
                placeholders = ",".join("?" for _ in kept)
                connection.execute(
                    "INSERT OR REPLACE INTO cookies (" + ",".join(kept) + ") VALUES (" + placeholders + ")",
                    [unwrap(record[name]) for name in kept]
                )
        connection.commit()
        connection.close()
        os.chmod(target, 0o600)
    return 0


if sys.argv[1] == "fingerprint":
    sys.exit(fingerprint())
if sys.argv[1] == "export":
    sys.exit(export(sys.argv[2], sys.argv[3]))
sys.exit(restore(sys.argv[2], sys.argv[3]))
`;

async function runScript(
  computer: CookieComputer,
  script: string,
  args: readonly string[]
): Promise<{ readonly ok: boolean; readonly output: string }> {
  await computer.files.uploadFile(Buffer.from(PYTHON, "utf8"), script, TIMEOUT_SECONDS);
  const result = await computer.shell.executeCommand(
    `python3 ${script} ${args.join(" ")}`,
    undefined,
    undefined,
    TIMEOUT_SECONDS
  );
  return { ok: (result.exitCode ?? 0) === 0, output: (result.result ?? "").trim() };
}

/**
 * Puts the person's saved logins into the profile chrome is about to open.
 *
 * Best effort throughout: a chat with no verified person, a first ever chat with
 * nothing saved, a row that will not open. Every one of those is a chat that
 * starts logged out, which is what every chat did before this, so none of them
 * is worth failing a turn over.
 * Returns true when saved site rows need Chrome's live CDP because it is
 * already running or has no cookie database to import into yet.
 */
export async function restoreBrowserCookies(computer: CookieComputer, owner: CookieOwner | null): Promise<boolean> {
  if (!carryingEnabled()) return false;
  const paths = handoff();
  let handed = false;
  try {
    const person = await cookiePerson(owner);
    if (person === null) return false;
    const stored = await browserLogins(person.orgId, person.principalId);
    if (stored.length === 0) return false;
    const sites: Record<string, readonly CookieRow[]> = {};
    let base: Buffer | null = null;
    for (const login of stored) {
      if (login.kind === PROFILE_KIND) {
        base = Buffer.from(login.login, "base64");
        continue;
      }
      // one row that will not parse is that site logged out, not every other
      // site with it
      let rows: unknown;
      try {
        rows = JSON.parse(login.login);
      } catch {
        continue;
      }
      if (!Array.isArray(rows)) continue;
      sites[login.site] = rows as readonly CookieRow[];
    }
    if (Object.keys(sites).length === 0 && base === null) return false;
    const hasPlaintext = Object.values(sites).some(rows => rows.some(row =>
      typeof row.value === "string" && row.value.length > 0
    ));
    const diskSites = Object.fromEntries(Object.entries(sites).map(([site, rows]) =>
      [site, rows.filter(row => typeof row.value !== "string" || row.value.length === 0)]));
    if (hasPlaintext) {
      const active = await computer.shell.executeCommand(
        `curl -fsS --max-time 2 http://127.0.0.1:${BROWSER_CHROME_CDP_PORT}/json/version >/dev/null 2>&1`,
        undefined, undefined, 5
      ).catch(() => ({ exitCode: 1 }));
      if (active.exitCode === 0) return true;
    }
    if (base === null) {
      if (Object.values(diskSites).every(rows => rows.length === 0)) return hasPlaintext;
      const present = await computer.shell.executeCommand(
        COOKIE_PATHS.map(path => `[ -f ${path} ]`).join(" || "), undefined, undefined, TIMEOUT_SECONDS
      );
      if ((present.exitCode ?? 0) !== 0) return true;
    }
    handed = true;
    await computer.files.uploadFile(Buffer.from(JSON.stringify(diskSites), "utf8"), paths.json, TIMEOUT_SECONDS);
    if (base !== null) await computer.files.uploadFile(base, paths.db, TIMEOUT_SECONDS);
    await runScript(computer, paths.script, ["restore", paths.json, paths.db]);
    return hasPlaintext;
  } catch {
    return false;
  } finally {
    // the plaintext handoff is deleted whether or not the import worked, and a
    // chat that was handed nothing costs the machine no command at all
    if (handed) {
      await computer.shell
        .executeCommand(`rm -f ${paths.json} ${paths.db} ${paths.script}`, undefined, undefined, TIMEOUT_SECONDS)
        .catch(() => undefined);
    }
  }
}

/** Import plaintext cookies through a runtime-owned, short-lived Chrome port. */
export async function restoreBrowserCookiesLive(computer: CookieComputer, owner: CookieOwner | null): Promise<void> {
  if (!carryingEnabled()) return;
  let preview: Awaited<ReturnType<typeof openVmCookieCdp>> | undefined;
  try {
    const cookies = (await storedBrowserCookieSites(owner))
      .flatMap(rows => rows.map(toCdpCookie).filter((cookie): cookie is CdpCookie => cookie !== null));
    if (cookies.length === 0 || computer.openPort === undefined) return;
    preview = await openVmCookieCdp(computer as CookieComputer & { openPort: NonNullable<CookieComputer["openPort"]> });
    const versionUrl = new URL(preview.url);
    versionUrl.pathname = `${versionUrl.pathname.replace(/\/$/u, "")}/json/version`;
    const response = await fetch(versionUrl, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return;
    const version: unknown = await response.json();
    if (typeof version !== "object" || version === null || !("webSocketDebuggerUrl" in version)
      || typeof version.webSocketDebuggerUrl !== "string") return;
    const browserUrl = new URL(version.webSocketDebuggerUrl);
    const endpoint = new URL(preview.url);
    endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
    endpoint.pathname = `${endpoint.pathname.replace(/\/$/u, "")}${browserUrl.pathname}`;
    await cookieCdp(endpoint.href, "Storage.setCookies", { cookies });
  } catch {
    return;
  } finally {
    await preview?.close().catch(() => undefined);
  }
}

/** What the profile looked like when each machine was last stored from, by machine id. */
const storedAt = new Map<string, string>();
/** Machines the runtime has stored for, bounded so a long-lived process cannot grow forever. */
const STORED_LIMIT = 500;

/**
 * Stores the logins of a computer that is still running, once per change.
 *
 * A computer is stopped by whatever notices it first, and that is usually the
 * provider's own idle timer rather than this process, which by then is long
 * gone: a save that only happens on the way to a stop is a save that mostly
 * never happens. So every turn that lets go of a computer stores what the
 * profile holds at that moment, and chrome stays open.
 *
 * The profile is copied out only when something has changed since the last
 * store, which most turns have not, because the copy costs several round trips
 * to the machine. What counts as changed is every file the profile is made of,
 * since chrome writes a login through a journal beside the database, plus the
 * cookies chrome is serving from memory, since a login made this turn is
 * usually not in any file yet.
 */
export async function keepBrowserCookiesFresh(
  computer: CookieComputer,
  owner: CookieOwner | null,
  machineId: string
): Promise<void> {
  if (!carryingEnabled()) return;
  const script = handoff().script;
  try {
    const changed = (await runScript(computer, script, ["fingerprint"])).output;
    if (changed.length === 0) return;
    if (storedAt.get(machineId) === changed) return;
    await saveBrowserCookies(computer, owner);
    if (storedAt.size >= STORED_LIMIT) storedAt.clear();
    storedAt.set(machineId, changed);
  } catch {
    return;
  } finally {
    await computer.shell
      .executeCommand(`rm -f ${script}`, undefined, undefined, TIMEOUT_SECONDS)
      .catch(() => undefined);
  }
}

/**
 * Stores the logins this chat ended with, for the next computer this person gets.
 *
 * What is stored is chrome's profile merged with the cookies the running chrome
 * is serving, so a login made moments ago is stored rather than missed. Sites
 * this chat never touched keep the row another chat wrote: only the sites in
 * this profile are replaced.
 */
export async function saveBrowserCookies(computer: CookieComputer, owner: CookieOwner | null): Promise<void> {
  if (!carryingEnabled()) return;
  const paths = handoff();
  try {
    const person = await cookiePerson(owner);
    if (person === null) return;
    if (!(await runScript(computer, paths.script, ["export", paths.json, paths.db])).ok) return;
    const exported: unknown = JSON.parse(
      (await computer.files.downloadFile(paths.json, TIMEOUT_SECONDS)).toString("utf8")
    );
    if (exported === null || typeof exported !== "object") return;
    const sites: Record<string, readonly CookieRow[]> = {};
    for (const [host, rows] of Object.entries(exported as Record<string, unknown>)) {
      if (!Array.isArray(rows) || rows.length === 0) continue;
      sites[host] = rows as readonly CookieRow[];
    }
    if (Object.keys(sites).length === 0) return;
    // the whole database goes too, as the schema a later machine starts from
    const db = await computer.files.downloadFile(paths.db, TIMEOUT_SECONDS);
    await storeBrowserCookieSites(owner, sites);
    await saveBrowserLogins(person.orgId, person.principalId, [
      { kind: PROFILE_KIND, site: "", login: db.toString("base64") }
    ]);
  } catch {
    return;
  } finally {
    await computer.shell
      .executeCommand(`rm -f ${paths.json} ${paths.db} ${paths.script}`, undefined, undefined, TIMEOUT_SECONDS)
      .catch(() => undefined);
  }
}
