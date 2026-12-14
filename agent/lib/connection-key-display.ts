/** Safe form metadata only. Credential values never belong in this shape. */
export interface ConnectionKeyField {
  name: string;
  label: string;
  secret?: boolean;
  options?: { value: string; label: string }[];
  defaultValue?: string;
}

export interface ConnectionKeyRequest {
  attempt: string;
  integration: string;
  fields: ConnectionKeyField[];
  scope?: "personal" | "workspace";
}

/** Accept only the structured result of Puffle's trusted workspace tool. */
export function readConnectionKeyRequest(toolName: string | undefined, output: unknown): ConnectionKeyRequest | null {
  if (toolName !== "workspace") return null;
  if (typeof output !== "object" || output === null || Array.isArray(output)) return null;
  const record = output as Record<string, unknown>;
  if (record.ok !== true || record.status !== "needs_key") return null;
  if (
    typeof record.attempt !== "string"
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(record.attempt)
  ) return null;
  if (typeof record.service !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(record.service)) return null;
  if (!Array.isArray(record.fields) || record.fields.length === 0 || record.fields.length > 4) return null;

  const seen = new Set<string>();
  const fields: ConnectionKeyField[] = [];
  for (const candidate of record.fields) {
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return null;
    const field = candidate as Record<string, unknown>;
    if (typeof field.name !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/u.test(field.name)) return null;
    if (typeof field.label !== "string" || field.label.trim().length === 0 || field.label.length > 120) return null;
    if (seen.has(field.name)) return null;
    seen.add(field.name);
    const secret = field.secret === false ? false : undefined;
    let options: ConnectionKeyField["options"];
    if (field.options !== undefined) {
      if (!Array.isArray(field.options) || field.options.length === 0 || field.options.length > 20) return null;
      const seenOptions = new Set<string>();
      options = [];
      for (const candidateOption of field.options) {
        if (typeof candidateOption !== "object" || candidateOption === null || Array.isArray(candidateOption)) return null;
        const option = candidateOption as Record<string, unknown>;
        if (typeof option.value !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/u.test(option.value)) return null;
        if (typeof option.label !== "string" || option.label.trim().length === 0 || option.label.length > 120) return null;
        if (seenOptions.has(option.value)) return null;
        seenOptions.add(option.value);
        options.push({ value: option.value, label: option.label.trim() });
      }
    }
    const defaultValue = options === undefined
      ? undefined
      : typeof field.defaultValue === "string" && options.some((option) => option.value === field.defaultValue)
        ? field.defaultValue
        : options[0].value;
    const label = field.label.trim();
    fields.push({ name: field.name, label: label === "value" && secret !== false ? "API key" : label, secret, options, defaultValue });
  }
  return { attempt: record.attempt, integration: record.service, fields,
    ...(record.scope === "workspace" || record.scope === "personal" ? { scope: record.scope } : {}) };
}

/** Serialize just the metadata needed to redraw a form, never its tool prose or values. */
export function connectionKeyDisplay(toolName: string | undefined, output: unknown): Record<string, unknown> | undefined {
  const request = readConnectionKeyRequest(toolName, output);
  return request === null ? undefined : {
    ok: true, status: "needs_key", service: request.integration, attempt: request.attempt, fields: request.fields,
    ...(request.scope ? { scope: request.scope } : {})
  };
}
