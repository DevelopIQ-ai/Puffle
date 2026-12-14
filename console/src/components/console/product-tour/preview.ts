/** How the journey is being previewed in local development, or null when it is live. */
export type TourPreview = "role" | "admin" | "member";

const PREVIEW_STORAGE_KEY = "puffle:tour-preview";

/**
 * Local development only: `?tour=preview` shows the tips to any account, from
 * the start, with the role the server reports; `?tour=admin` and
 * `?tour=member` pick the role; `?tour=off` stops. Nothing is saved while
 * previewing, so the tips can be walked through again and again.
 */
export function readTourPreview(): TourPreview | null {
  if (process.env.NODE_ENV === "production") return null;
  try {
    const requested = new URLSearchParams(window.location.search).get("tour");
    if (requested === "off" || requested === "preview" || requested === "admin" || requested === "member") {
      window.sessionStorage.setItem(PREVIEW_STORAGE_KEY, requested);
    }
    const stored = window.sessionStorage.getItem(PREVIEW_STORAGE_KEY);
    if (stored === "admin" || stored === "member") return stored;
    return stored === "preview" ? "role" : null;
  } catch {
    return null;
  }
}
