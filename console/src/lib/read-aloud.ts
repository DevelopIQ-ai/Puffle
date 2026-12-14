let stopCurrentReading: (() => void) | undefined;

/** Use the rendered reply so markdown and interface source are not spoken. */
export function readAloudText(content: HTMLElement): string {
  const copy = content.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('button, svg, script, style, annotation, [hidden], [aria-hidden="true"]').forEach(node => node.remove());
  copy.querySelectorAll("p, div, pre, li, h1, h2, h3, h4, h5, h6, tr, br").forEach(node => node.append("\n"));
  copy.querySelectorAll("td, th").forEach(node => node.append(" "));
  return (copy.textContent ?? "").replace(/[\t ]+/gu, " ").replace(/ *\n */gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
}

export function speechChunks(text: string): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > 0) {
    let end = Math.min(rest.length, 240);
    if (end < rest.length) {
      const boundary = rest.slice(0, end + 1).search(/\s\S*$/u);
      if (boundary > 0) end = boundary;
      else if (/[\uD800-\uDBFF]/u.test(rest[end - 1]!)) end--;
    }
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  return chunks;
}

/** Only one reply can own the browser's speech queue at a time. */
export function startReading(text: string, onFinish: (failed: boolean) => void): () => void {
  stopCurrentReading?.();
  const speech = window.speechSynthesis;
  const chunks = speechChunks(text);
  let stopped = false;
  let utterance: SpeechSynthesisUtterance | undefined;
  let index = 0;

  const finish = (failed = false) => {
    if (stopped) return;
    stopped = true;
    if (utterance) utterance.onend = utterance.onerror = null;
    if (stopCurrentReading === stop) stopCurrentReading = undefined;
    onFinish(failed);
  };
  const stop = () => {
    if (stopped) return;
    finish();
    speech.cancel();
  };
  const next = () => {
    if (stopped) return;
    if (index === chunks.length) {
      finish();
      return;
    }
    try {
      utterance = new SpeechSynthesisUtterance(chunks[index++]!);
      utterance.onend = next;
      utterance.onerror = () => finish(true);
      speech.speak(utterance);
      speech.resume();
    } catch {
      finish(true);
      speech.cancel();
    }
  };
  stopCurrentReading = stop;
  speech.cancel();
  next();
  return stop;
}
