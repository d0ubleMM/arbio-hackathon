export class PhotoPreparationBusy extends Error {}

/** Bound decoder CPU without turning a temporary capacity limit into a failed image validation. */
let active = 0
export async function withPhotoDecoder<T>(decode: () => Promise<T>): Promise<T> {
  if (active >= 2) throw new PhotoPreparationBusy()
  active++
  try { return await decode() }
  finally { active-- }
}
