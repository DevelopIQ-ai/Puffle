import { isByokModelChoice, isPersonalCodexModelChoice, isPersonalClaudeModelChoice } from "./model-choices";
import { PUFFLE_MODEL_CATALOG } from "./model-catalog.generated";

const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
const PDF_MEDIA_TYPE = "application/pdf";
const SPREADSHEET_MEDIA_TYPES = new Set([
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
]);

export type AttachmentMediaType = (typeof IMAGE_MEDIA_TYPES)[number] | typeof PDF_MEDIA_TYPE;

export interface AttachmentCapabilities {
  readonly mediaTypes: readonly AttachmentMediaType[];
}

const NO_ATTACHMENTS: AttachmentCapabilities = { mediaTypes: [] };
const IMAGE_ATTACHMENTS: AttachmentCapabilities = { mediaTypes: IMAGE_MEDIA_TYPES };
const PDF_ATTACHMENTS: AttachmentCapabilities = { mediaTypes: [...IMAGE_MEDIA_TYPES, PDF_MEDIA_TYPE] };

/** The attachment MIME types Puffle accepts for one model choice. */
export function attachmentCapabilitiesForModel(model: string): AttachmentCapabilities {
  if (isPersonalClaudeModelChoice(model)) return IMAGE_ATTACHMENTS;
  if (isPersonalCodexModelChoice(model) || isByokModelChoice(model)) return PDF_ATTACHMENTS;
  const managed = PUFFLE_MODEL_CATALOG.find((entry) => entry.id === model);
  const inputModalities: readonly string[] = managed?.inputModalities ?? [];
  if (!inputModalities.includes("image")) return NO_ATTACHMENTS;
  return inputModalities.includes("pdf") ? PDF_ATTACHMENTS : IMAGE_ATTACHMENTS;
}

/** The compact HTML picker value for a policy-projected MIME list. */
export function attachmentAcceptValue(mediaTypes: readonly AttachmentMediaType[]): string {
  const acceptsImages = IMAGE_MEDIA_TYPES.every((mediaType) => mediaTypes.includes(mediaType));
  return [
    ...(acceptsImages ? ["image/*"] : mediaTypes.filter((mediaType) => mediaType.startsWith("image/"))),
    ...(mediaTypes.includes(PDF_MEDIA_TYPE) ? [PDF_MEDIA_TYPE] : [])
  ].join(",");
}

/** Explains why a file cannot be attached, or returns null when it is permitted. */
export function attachmentValidationError(model: string, mediaType: string): string | null {
  if (SPREADSHEET_MEDIA_TYPES.has(mediaType)) return "Spreadsheets are not supported yet.";
  const capabilities = attachmentCapabilitiesForModel(model);
  if (capabilities.mediaTypes.includes(mediaType as AttachmentMediaType)) return null;
  if (capabilities.mediaTypes.length === 0) return "This model does not accept attachments.";
  if (mediaType === PDF_MEDIA_TYPE) return "This attachment requires a model that supports PDFs.";
  return "This model does not accept this attachment type.";
}
