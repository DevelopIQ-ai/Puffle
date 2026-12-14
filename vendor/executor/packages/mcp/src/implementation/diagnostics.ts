import { Schema, SchemaAST } from "effect";

/** The prototype signature UserFacingError.define wires onto every instance it builds. */
type PresentedError = {
  _tag?: unknown;
  code?: unknown;
  title?: unknown;
  description?: unknown;
  recovery?: { action?: unknown };
  fixPrompt?: unknown;
};

/** Schema identifiers are static; an error's name, message and fields can contain private upstream data. */
export const diagnostic = (error: Error): string => {
  // A UserFacingError's title, description and recovery action are authored to be
  // shown and never carry provider contents. Require its full prototype signature so
  // look-alike errors with same-named fields still collapse to their schema tag.
  const presented = error as PresentedError;
  if (
    typeof presented.title === "string" &&
    typeof presented.description === "string" &&
    typeof presented.code === "string" &&
    presented.code === presented._tag &&
    typeof presented.fixPrompt === "string"
  ) {
    const action =
      typeof presented.recovery?.action === "string" ? ` ${presented.recovery.action}` : "";
    return `${presented.title} (${presented.code}): ${presented.description}${action}`;
  }
  const schema = error.constructor;
  return Schema.isSchema(schema) ? (SchemaAST.resolveIdentifier(schema.ast) ?? "Error") : "Error";
};
