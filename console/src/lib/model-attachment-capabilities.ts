import type { ModelInfo } from "./console-api";

const IMAGE_MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/** The containers Puffle's video understanding and inline playback both accept. */
const VIDEO_MEDIA_TYPES = ["video/mp4", "video/webm"];

function selectedModel(model: ModelInfo | null) {
  if (model?.model === null || model === null) return undefined;
  return model.options.find((option) => option.id === model.model || option.fastId === model.model);
}

/** The selected model's HTML file-picker filter. */
export function attachmentAcceptForModel(model: ModelInfo | null): string {
  void model;
  return "*/*";
}

/** Whether a file can be sent as native model input rather than a computer path. */
export function modelSupportsNativeAttachment(model: ModelInfo | null, mediaType: string): boolean {
  return selectedModel(model)?.attachmentMediaTypes?.includes(mediaType) ?? false;
}

/** The visible explanation for an attachment retained after a model change. */
export function attachmentErrorForModel(model: ModelInfo | null, mediaType: string): string | null {
  // Videos travel the general attachment path regardless of model; the picker
  // check exists so a format the video tool would refuse fails before upload.
  if (mediaType.startsWith("video/") && !VIDEO_MEDIA_TYPES.includes(mediaType)) {
    return "Videos must be MP4 or WebM files. Convert the file and attach it again.";
  }
  if (!mediaType.startsWith("image/")) return null;
  const mediaTypes = selectedModel(model)?.attachmentMediaTypes ?? [];
  if (mediaTypes.includes(mediaType)) return null;
  if (IMAGE_MEDIA_TYPES.includes(mediaType)) return "The selected model does not accept images. Choose a model that supports images or remove the attachment.";
  return "The selected model does not accept this attachment type. Remove the attachment or choose a compatible model.";
}
