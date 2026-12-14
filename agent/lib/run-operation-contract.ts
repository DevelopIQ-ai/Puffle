/** One fixed-operation argument budget, shared by run and repository bindings. */
export const RUN_OPERATION_ARGUMENT_LIMIT = 20_000;
const MAX_DEPTH = 16;
function withinDepth(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;
  if (Array.isArray(value)) return value.every(item => withinDepth(item, depth + 1));
  return value === null || typeof value !== "object" || Object.values(value).every(item => withinDepth(item, depth + 1));
}
export function runOperationArgumentsFit(value: unknown): boolean {
  try {
    const encoded = JSON.stringify(value);
    return encoded !== undefined && encoded.length <= RUN_OPERATION_ARGUMENT_LIMIT && withinDepth(value);
  } catch { return false; }
}

/** Why arguments do not fit, with the measured size, so the model can correct them. */
export function runOperationArgumentsProblem(value: unknown): string {
  let encoded: string | undefined;
  try { encoded = JSON.stringify(value); } catch { encoded = undefined; }
  if (encoded === undefined) return "Operation arguments cannot be encoded as JSON.";
  if (encoded.length > RUN_OPERATION_ARGUMENT_LIMIT) {
    return `Operation arguments are ${encoded.length} characters as JSON. The limit is ${RUN_OPERATION_ARGUMENT_LIMIT}.`;
  }
  return `Operation arguments are nested more than ${MAX_DEPTH} levels deep.`;
}
