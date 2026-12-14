import { isIP } from "node:net";
import type { LookupAddress, LookupOptions } from "node:dns";
import { lookup } from "node:dns/promises";

function parseIpv6(address: string): number[] | null {
  const normalized = address.toLowerCase().replace(/%.*$/u, "");
  const halves = normalized.split("::");
  if (halves.length > 2) return null;

  const parseHalf = (half: string): number[] => {
    if (half === "") return [];
    const parts = half.split(":");
    const values: number[] = [];
    for (const [index, part] of parts.entries()) {
      if (part.includes(".")) {
        if (index !== parts.length - 1) return [];
        const octets = part.split(".").map(Number);
        if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
          return [];
        }
        values.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/u.test(part)) return [];
      values.push(Number.parseInt(part, 16));
    }
    return values;
  };

  const left = parseHalf(halves[0]);
  const right = halves.length === 2 ? parseHalf(halves[1]) : [];
  if (left.length === 0 && halves[0] !== "") return null;
  if (right.length === 0 && halves.length === 2 && halves[1] !== "") return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  if (left.length + right.length >= 8) return null;
  return [...left, ...Array.from({ length: 8 - left.length - right.length }, () => 0), ...right];
}

export function isForbiddenAddress(address: string): boolean {
  const normalized = address.toLowerCase().replace(/%.*$/u, "");
  const family = isIP(normalized);
  if (family === 4) {
    const octets = normalized.split(".").map(Number);
    const value = ((octets[0] * 256 + octets[1]) * 256 + octets[2]) * 256 + octets[3];
    const inRange = (start: number, end: number) => value >= start && value <= end;
    return (
      inRange(0x00000000, 0x00ffffff) ||
      inRange(0x0a000000, 0x0affffff) ||
      inRange(0x64400000, 0x647fffff) ||
      inRange(0x7f000000, 0x7fffffff) ||
      inRange(0xa9fe0000, 0xa9feffff) ||
      inRange(0xac100000, 0xac1fffff) ||
      inRange(0xc0000000, 0xc00000ff) ||
      inRange(0xc0000200, 0xc00002ff) ||
      inRange(0xc0a80000, 0xc0a8ffff) ||
      inRange(0xc6120000, 0xc613ffff) ||
      inRange(0xc6336400, 0xc63364ff) ||
      inRange(0xcb007100, 0xcb0071ff) ||
      inRange(0xe0000000, 0xffffffff)
    );
  }
  if (family !== 6) return true;
  const hextets = parseIpv6(normalized);
  if (hextets === null) return true;
  const first = hextets[0];
  const second = hextets[1];
  const embeddedIpv4 = `${hextets[6] >> 8}.${hextets[6] & 0xff}.${hextets[7] >> 8}.${hextets[7] & 0xff}`;
  const isV4Compatible = hextets.slice(0, 6).every((hextet) => hextet === 0);
  const isV4Mapped = isV4Compatible || (
    hextets.slice(0, 5).every((hextet) => hextet === 0) &&
    hextets[5] === 0xffff
  );
  const isNat64 = first === 0x64 && second === 0xff9b && hextets.slice(2, 6).every((hextet) => hextet === 0);
  if (isV4Mapped || isNat64) return isForbiddenAddress(embeddedIpv4);
  return (
    hextets.every((hextet) => hextet === 0) ||
    (hextets.slice(0, 7).every((hextet) => hextet === 0) && hextets[7] === 1) ||
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfe80
  );
}

export function validatePublicUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.port !== "" && url.port !== "80" && url.port !== "443") return null;
  const hostname = url.hostname.toLowerCase().replace(/^\[(.*)\]$/u, "$1").replace(/\.$/u, "");
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "internal" ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".local")
  ) {
    return null;
  }
  if (isIP(hostname) !== 0 && isForbiddenAddress(hostname)) return null;
  return url;
}

export type PublicResolver = (
  hostname: string,
  options: { all: true; verbatim: true }
) => Promise<LookupAddress[]>;

export type PublicLookup = (
  hostname: string,
  options: LookupOptions,
  callback: (
    error: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number
  ) => void
) => void;

function lookupError(message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = "EADDRNOTAVAIL";
  return error;
}

export function createPublicLookup(resolver: PublicResolver = lookup): PublicLookup {
  return (hostname, options, callback) => {
    void resolver(hostname, { all: true, verbatim: true })
      .then((addresses) => {
        if (addresses.length === 0 || addresses.some((entry) => isForbiddenAddress(entry.address))) {
          callback(lookupError("link target resolves to a private network"), "", 0);
          return;
        }
        if (options.all === true) {
          callback(null, addresses);
          return;
        }
        callback(null, addresses[0].address, addresses[0].family);
      })
      .catch((error: unknown) => {
        callback(error instanceof Error ? error : new Error("link target DNS lookup failed"), "", 0);
      });
  };
}

export async function assertPublicUrl(
  value: string,
  resolver: PublicResolver = lookup
): Promise<URL> {
  const url = validatePublicUrl(value);
  if (url === null) throw new Error("link target is not public");
  const hostname = url.hostname.replace(/^\[(.*)\]$/u, "$1");
  if (isIP(hostname) !== 0) return url;
  const addresses = await resolver(hostname, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some((entry) => isForbiddenAddress(entry.address))) {
    throw new Error("link target resolves to a private network");
  }
  return url;
}
