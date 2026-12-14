/** Independent upload paths settle together so cleanup cannot race a late write. */
export async function settleChatAttachmentUploads<G, F, I>(input: {
  general: () => Promise<readonly G[]>;
  files: () => Promise<readonly F[]>;
  images: () => Promise<readonly I[]>;
}): Promise<{ general: readonly G[]; files: readonly F[]; images: readonly I[] } & ({ ok: true } | { ok: false; cause: unknown })> {
  const [general, files, images] = await Promise.allSettled([
    Promise.resolve().then(input.general), Promise.resolve().then(input.files), Promise.resolve().then(input.images)
  ]);
  const values = {
    general: general.status === "fulfilled" ? general.value : [],
    files: files.status === "fulfilled" ? files.value : [],
    images: images.status === "fulfilled" ? images.value : []
  };
  const failed = [general, files, images].find((result) => result.status === "rejected");
  return failed?.status === "rejected" ? { ...values, ok: false, cause: failed.reason } : { ...values, ok: true };
}
