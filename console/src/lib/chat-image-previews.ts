/**
 * Ephemeral local previews for outgoing image rows.
 *
 * A fast send moves the composer's object URL into the outgoing message while
 * the upload settles in the background. The pending row shows that URL, and
 * once the durable `<puffle-image>` row replaces it the same preview stays
 * visible until the authenticated durable image has loaded and decoded. The
 * URLs are browser memory only: they are never written into pending records,
 * queues, or any serialized state, and a reload simply has no overlay.
 *
 * Ownership: registering a preview hands its object URL to this map. URLs are
 * revoked when their delivery is released (rejection, abandonment) or when the
 * whole scope ends (chat switch, unmount). Decoding the durable image only
 * ends the overlay's mount, not the preview: TranscriptImage remounts several
 * times per turn and a remount after first decode would otherwise find no
 * preview and collapse to the dimensionless durable img until it re-decodes.
 * An upload that resolves after its delivery was released loses its preview
 * instead of becoming durable evidence, because nothing can render it.
 */

interface DeliveryPreviews {
  /** Attachment index in the send to its local preview URL, pending-row order. */
  readonly byIndex: Map<number, string>;
  readonly scope: symbol;
}

interface UploadPreview {
  readonly deliveryId: string;
  readonly index: number;
  readonly scope: symbol;
  readonly url: string;
}

const previewsByDelivery = new Map<string, DeliveryPreviews>();
const previewsByUpload = new Map<string, UploadPreview>();

/**
 * URLs a released delivery handed back. Registry entries can be deleted while
 * a drawn row still references the URL (a retained refused bubble, a lazy
 * thumbnail whose fetch has not started), so they are revoked only when the
 * whole scope ends and every row is gone with it.
 */
const droppedByScope = new Map<symbol, Set<string>>();

function dropPreviewUrl(scope: symbol, url: string): void {
  const dropped = droppedByScope.get(scope);
  if (dropped === undefined) droppedByScope.set(scope, new Set([url]));
  else dropped.add(url);
}

/**
 * The previews a send took from the composer, keyed by that attachment's
 * position in the submission so the pending row aligns them without relying
 * on filenames.
 */
export function registerDeliveryImagePreviews(
  scope: symbol,
  deliveryId: string,
  previews: ReadonlyMap<number, string>
): void {
  if (previews.size === 0) return;
  previewsByDelivery.set(deliveryId, { byIndex: new Map(previews), scope });
}

/** Previews for the pending row, as a map of attachment index to object URL. */
export function deliveryImagePreviews(deliveryId: string): ReadonlyMap<number, string> | undefined {
  return previewsByDelivery.get(deliveryId)?.byIndex;
}

/**
 * Moves a resolved upload's preview into durable matching: a stored
 * `upload:<sha256>` marker in the accepted message finds its local preview by
 * id. Returns false when the delivery is already gone; its release already
 * handed the URL to the scope's deferred revocation, so nothing further owns
 * or must revoke it.
 */
export function bindUploadImagePreview(
  deliveryId: string,
  index: number,
  uploadId: string,
  url: string
): boolean {
  const delivery = previewsByDelivery.get(deliveryId);
  if (delivery === undefined) return false;
  // Upload ids are content-addressed: resending the same image rebinds the
  // entry to the new delivery. The replaced URL defers revocation like every
  // other released preview, since a mounted row may still reference it.
  const previous = previewsByUpload.get(uploadId);
  if (previous !== undefined && previous.url !== url) dropPreviewUrl(previous.scope, previous.url);
  previewsByUpload.set(uploadId, { deliveryId, index, scope: delivery.scope, url });
  return true;
}

/** The local preview for one stored upload, while its durable image loads. */
export function uploadImagePreview(uploadId: string): string | undefined {
  return previewsByUpload.get(uploadId)?.url;
}

/**
 * One mounted row reports its durable image decoded: the pending row's copy
 * of this preview is done, but the upload entry itself survives. The durable
 * img remounts again later in the same turn and remounts need the preview to
 * hold the image's box until they re-decode; the URL is revoked on delivery
 * release or scope teardown, not here.
 */
export function retireUploadImagePreview(uploadId: string): void {
  const preview = previewsByUpload.get(uploadId);
  if (preview === undefined) return;
  const delivery = previewsByDelivery.get(preview.deliveryId);
  if (delivery !== undefined) {
    delivery.byIndex.delete(preview.index);
    if (delivery.byIndex.size === 0) previewsByDelivery.delete(preview.deliveryId);
  }
}

/**
 * Drops every preview a delivery still owns: its unsent uploads and any
 * already-bound upload previews. Rejection restores the submission with its
 * own fresh previews, but a rejected send's row can outlive this call, so the
 * URLs themselves stay fetchable until the scope ends.
 */
export function releaseDeliveryImagePreviews(deliveryId: string): void {
  const delivery = previewsByDelivery.get(deliveryId);
  if (delivery !== undefined) {
    previewsByDelivery.delete(deliveryId);
    for (const url of delivery.byIndex.values()) dropPreviewUrl(delivery.scope, url);
  }
  for (const [uploadId, preview] of previewsByUpload) {
    if (preview.deliveryId !== deliveryId) continue;
    previewsByUpload.delete(uploadId);
    dropPreviewUrl(preview.scope, preview.url);
  }
}

/** Revokes everything one upload scope still holds: chat switch or unmount. */
export function clearDeliveryImagePreviews(scope: symbol): void {
  for (const [deliveryId, delivery] of previewsByDelivery) {
    if (delivery.scope !== scope) continue;
    previewsByDelivery.delete(deliveryId);
    for (const url of delivery.byIndex.values()) URL.revokeObjectURL(url);
  }
  for (const [uploadId, preview] of previewsByUpload) {
    if (preview.scope !== scope) continue;
    previewsByUpload.delete(uploadId);
    URL.revokeObjectURL(preview.url);
  }
  const dropped = droppedByScope.get(scope);
  if (dropped !== undefined) {
    droppedByScope.delete(scope);
    for (const url of dropped) URL.revokeObjectURL(url);
  }
}
