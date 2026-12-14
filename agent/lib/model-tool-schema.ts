import { wrapLanguageModel } from "ai";
import type { JSONSchema7, JSONSchema7Definition, LanguageModelV4 } from "@ai-sdk/provider";

/** One model-facing contract for every adapter; Eve keeps the original runtime validator. */
export function withModelToolSchemas(model: LanguageModelV4): LanguageModelV4 {
  return wrapLanguageModel({ model, middleware: {
    specificationVersion: "v4",
    transformParams: async ({ params }) => ({ ...params, tools: params.tools?.map(tool => tool.type === "function"
      ? { ...tool, inputSchema: modelToolSchema(tool.inputSchema) } : tool) })
  } });
}

function modelToolSchema(schema: JSONSchema7): JSONSchema7 {
  const branches: JSONSchema7Definition[] | undefined = schema.anyOf ?? schema.oneOf;
  if (schema.properties || !branches?.length || !branches.every(
    (branch): branch is JSONSchema7 => typeof branch === "object"
      && branch.type === "object" && branch.additionalProperties === false
  )) return schema;

  const alternatives = new Map<string, JSONSchema7Definition[]>();
  for (const branch of branches) {
    for (const [name, definition] of Object.entries(branch.properties ?? {})) {
      const values = alternatives.get(name) ?? [];
      if (!values.some(value => JSON.stringify(value) === JSON.stringify(definition))) values.push(definition);
      alternatives.set(name, values);
    }
  }
  const properties = Object.fromEntries([...alternatives].map(([name, values]) => [
    name, values.length === 1 ? values[0]! : { anyOf: values }
  ]));
  const required = branches[0]!.required?.filter((name: string) => branches.every(branch => branch.required?.includes(name)));
  // Root unions can lose their field types upstream. Branch validation stays in Eve.
  const flattened: JSONSchema7 = { ...schema, type: "object", properties, additionalProperties: false };
  if (required?.length) flattened.required = required;
  delete flattened.anyOf;
  delete flattened.oneOf;
  return flattened;
}
