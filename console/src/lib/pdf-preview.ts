/** Whether an attachment is a PDF, by its type or, when the browser gave none, its name. */
export function isPdf(mediaType: string, filename?: string): boolean {
  return mediaType === "application/pdf" || (mediaType === "" && /\.pdf$/i.test(filename ?? ""));
}

/**
 * Draws a PDF's first page into a PNG, `width` CSS pixels wide at the
 * screen's density, and returns it as an object URL the caller revokes.
 * pdf.js loads only when a PDF is first previewed, and the document is closed
 * again whether or not the page drew, so an aborted or broken file leaves no
 * worker work behind.
 */
export async function renderPdfFirstPage(url: string, width: number, signal: AbortSignal): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  if (pdfjs.GlobalWorkerOptions.workerSrc === "") {
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/legacy/build/pdf.worker.min.mjs", import.meta.url).toString();
  }
  signal.throwIfAborted();
  const task = pdfjs.getDocument({ url });
  const abort = () => void task.destroy();
  signal.addEventListener("abort", abort);
  try {
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const scale = (width * Math.min(window.devicePixelRatio || 1, 3)) / page.getViewport({ scale: 1 }).width;
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport }).promise;
    signal.throwIfAborted();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (blob === null) throw new Error("The page could not be drawn.");
    return URL.createObjectURL(blob);
  } finally {
    signal.removeEventListener("abort", abort);
    void task.destroy();
  }
}
