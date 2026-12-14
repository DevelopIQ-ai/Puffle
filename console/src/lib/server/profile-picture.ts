/**
 * A person's picture, fetched from the account they signed in with when Clerk
 * was handed none.
 *
 * Google Workspace and Microsoft 365 both keep a directory photo for every
 * person, but the sign-in handshake does not always carry it: Google in
 * particular sends an empty picture for some Workspace accounts. Clerk holds
 * the OAuth token the person granted at sign-in, so the photo can be asked for
 * afterwards from the provider's own profile endpoint and saved as the
 * person's Clerk picture. Until then they are initials on a colour.
 *
 * Only fixed, well known hosts are talked to: Google's People and userinfo
 * endpoints and Microsoft Graph, all over the person's own token. The one
 * variable address, the picture URL Google names, is accepted only when it is
 * on googleusercontent. Every step is best effort: a person without a picture
 * is fine, a console that fails to load because of one is not.
 */

const MAX_PICTURE_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 2500;

const GOOGLE_PEOPLE_PHOTOS =
  "https://people.googleapis.com/v1/people/me?personFields=photos";
const GOOGLE_USERINFO = "https://www.googleapis.com/oauth2/v3/userinfo";
const MICROSOFT_PHOTO =
  "https://graph.microsoft.com/v1.0/me/photos/240x240/$value";

export type PictureProvider = "google" | "microsoft";

/** The providers whose profile photo this module knows how to ask for. */
export function pictureProviderFor(provider: string): PictureProvider | null {
  const name = provider.replace(/^oauth_/, "");
  if (name === "google") return "google";
  if (name === "microsoft") return "microsoft";
  return null;
}

/**
 * Google's picture address, or null when it is not one this code will fetch.
 * Google's own default silhouette is a picture too, and is refused: a person
 * is better served by their initials than by a grey stranger.
 */
export function googlePictureUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (!/(^|\.)googleusercontent\.com$/.test(url.hostname)) return null;
  if (url.pathname.includes("/default-user")) return null;
  return url.toString();
}

/**
 * The photo Google's People API names for the signed-in person, skipping the
 * generated default, then whatever the userinfo endpoint names. The People
 * API sees Workspace directory photos that the sign-in handshake does not.
 */
async function googlePictureAddress(
  token: string,
  fetchImpl: typeof fetch,
): Promise<string | null> {
  const headers = { authorization: `Bearer ${token}` };
  try {
    const response = await fetchImpl(GOOGLE_PEOPLE_PHOTOS, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.ok) {
      const body = (await response.json()) as {
        photos?: { url?: unknown; default?: unknown }[];
      };
      for (const photo of body.photos ?? []) {
        if (photo.default === true) continue;
        const url = googlePictureUrl(photo.url);
        if (url !== null) return url;
      }
    }
  } catch {
    // The People API may not be enabled for the OAuth project; userinfo is next.
  }
  try {
    const response = await fetchImpl(GOOGLE_USERINFO, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { picture?: unknown };
    return googlePictureUrl(body.picture);
  } catch {
    return null;
  }
}

/** An image response as a file Clerk can take, or null when it is not one. */
async function imageFile(response: Response): Promise<File | null> {
  if (!response.ok) return null;
  const type =
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ??
    "";
  if (!type.startsWith("image/") || type === "image/svg+xml") return null;
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PICTURE_BYTES)
    return null;
  return new File(
    [bytes],
    `picture.${type.replace("image/", "").replace("jpeg", "jpg")}`,
    { type },
  );
}

/**
 * The person's photo from the provider they signed in with, or null when the
 * provider has none, the token no longer works, or anything else went wrong.
 */
export async function fetchProfilePicture(
  provider: PictureProvider,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<File | null> {
  try {
    if (provider === "microsoft") {
      const response = await fetchImpl(MICROSOFT_PHOTO, {
        headers: { authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      return await imageFile(response);
    }
    const address = await googlePictureAddress(token, fetchImpl);
    if (address === null) return null;
    const response = await fetchImpl(address, {
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    return await imageFile(response);
  } catch {
    return null;
  }
}
