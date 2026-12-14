interface ConnectionResultDocumentOptions {
  title: string;
  message: string;
  failed: boolean;
  script?: string;
  /** Runs before the page is drawn, so a redirect from it never shows this page. */
  headScript?: string;
  actions?: Array<{ label: string; href: string }>;
  /**
   * Where a successful sign-in goes instead of this page. The page is never
   * drawn: `script` still tells the waiting Puffle tab the outcome, then this
   * tab closes, or comes back to Puffle when the browser will not close it.
   * A failure ignores it and stays, so the person can read what went wrong.
   */
  returnPath?: string;
}

/** A self-contained callback page that still works before the console app loads. */
export function connectionResultDocument({
  title,
  message,
  failed,
  script = "",
  headScript = "",
  actions = [],
  returnPath
}: ConnectionResultDocumentOptions): string {
  const leave = !failed && returnPath !== undefined && returnPath.startsWith("/") && !returnPath.startsWith("//");
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light dark" />
    <title>${escapeHtml(title)} | Puffle</title>
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&display=swap" />
    <style>
      :root {
        color-scheme: light;
        --background: #fafafa;
        --tile: #ffffff;
        --border: #eaeaea;
        --heading: #3f3f3f;
        --muted: #71717a;
        --button: #27272a;
        --button-hover: #18181b;
        --button-active: #09090b;
      }

      * { box-sizing: border-box; }

      body {
        align-items: center;
        background: var(--background);
        color: var(--heading);
        display: flex;
        font-family: Geist, Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        justify-content: center;
        margin: 0;
        min-height: 100vh;
        min-height: 100dvh;
        padding: 48px 24px;
      }

      main {
        align-items: center;
        display: flex;
        flex-direction: column;
        max-width: 460px;
        text-align: center;
        width: 100%;
      }

      .mark {
        align-items: center;
        background: var(--tile);
        border: 1px solid var(--border);
        border-radius: 10px;
        box-shadow: 0 1px 1px rgba(0, 0, 0, 0.04);
        display: flex;
        height: 48px;
        justify-content: center;
        margin-bottom: 24px;
        width: 48px;
      }

      .mark img { height: 24px; object-fit: contain; width: 24px; }

      h1 {
        color: var(--heading);
        font-size: 35px;
        font-weight: 700;
        letter-spacing: -0.03em;
        line-height: 1.15;
        margin: 0;
      }

      .message {
        color: var(--muted);
        font-size: 14.5px;
        line-height: 1.625;
        margin: 10px 0 0;
        max-width: 420px;
      }

      .return-link {
        align-items: center;
        background: var(--button);
        border-radius: 8px;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
        color: #ffffff;
        display: inline-flex;
        font-size: 13.5px;
        font-weight: 500;
        gap: 8px;
        margin-top: 28px;
        padding: 10px 16px;
        text-decoration: none;
        transition: background-color 150ms, box-shadow 150ms;
      }

      .return-link:hover { background: var(--button-hover); box-shadow: 0 4px 10px rgba(0, 0, 0, 0.12); }
      .return-link:active { background: var(--button-active); transform: scale(0.99); }

      .return-link:focus-visible {
        outline: 2px solid #6b6b6b;
        outline-offset: 2px;
      }

      .connection-options { display: flex; flex-direction: column; gap: 8px; margin-top: 20px; }
      .connection-options .return-link { justify-content: center; margin-top: 0; }

      @media (max-width: 640px) {
        body { padding: 32px 16px; }
        h1 { font-size: 32px; }
        .message { font-size: 14px; }
      }

      @media (prefers-color-scheme: dark) {
        :root {
          color-scheme: dark;
          --background: #101012;
          --tile: #18181b;
          --border: #27272a;
          --heading: #f4f4f5;
          --muted: #a1a1aa;
        }
      }
    </style>
    ${headScript}
    ${leave ? `<script>document.documentElement.style.visibility = "hidden";</script>` : ""}
  </head>
  <body>
    <main aria-labelledby="connection-result-title" role="${failed ? "alert" : "status"}">
      <div class="mark">
        <img alt="" aria-hidden="true" src="/puffle-blink.svg" />
      </div>
      <h1 id="connection-result-title">${escapeHtml(title)}</h1>
      <p class="message">${escapeHtml(message)}</p>
      ${actions.length === 0 ? "" : `<nav class="connection-options" aria-label="Connection options">${actions.map(action =>
        `<a class="return-link" href="${escapeHtml(action.href)}">${escapeHtml(action.label)}</a>`).join("")}</nav>`}
      <a class="return-link" href="/">Return to Puffle</a>
    </main>
    ${script}
    ${leave ? returnScript(returnPath) : ""}
  </body>
</html>`;
}

/** Closes a sign-in tab Puffle opened; a tab the browser keeps open goes back to Puffle instead. */
function returnScript(path: string): string {
  const target = JSON.stringify(path).replaceAll("<", "\\u003c");
  return `<script>
try { window.close(); } catch {}
setTimeout(() => { location.replace(${target}); }, 150);
</script>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
