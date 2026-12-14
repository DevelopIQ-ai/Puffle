/** Only compilation can produce this failure; the model's script has not run. */
export class BrowserScriptSyntaxError extends Error {
  constructor(detail: string) {
    super(`script syntax: ${detail}`);
    this.name = "BrowserScriptSyntaxError";
  }
}

/** Compile model source as data while reading the retained install marker. */
export function browserPythonSyntaxCheck(markerPath: string): string {
  return `import base64, json, os
from pathlib import Path
source = base64.b64decode(os.environ["PUFFLE_BROWSER_SCRIPT_SOURCE_B64"]).decode("utf-8")
error = None
try:
    compile(source, "<agent-script>", "exec")
except SyntaxError as cause:
    error = cause.msg + " (line " + str(cause.lineno) + ")"
try:
    marker = Path(${JSON.stringify(markerPath)}).read_text().strip()
except OSError:
    marker = ""
print(json.dumps({"marker": marker, "syntaxError": error}))
`;
}
