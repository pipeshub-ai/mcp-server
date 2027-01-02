type Slice = {
  bytes: string;
  mimeType: string;
  totalBytes: number;
  digest?: string;
  nextOffset?: number;
};

/**
 * The file joined from the preview tool's slices. A file replaced while it
 * loads would join the start of one version to the end of another, so a
 * slice of another file than the first one's fails the load.
 */
export async function joinSlices(
  read: (offset: number) => Promise<Slice>,
  onProgress?: (received: number, total: number) => void,
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const parts: Uint8Array[] = [];
  let first: Slice | undefined;
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const slice: Slice = await read(offset);
    first ??= slice;
    if (slice.digest !== first.digest) {
      throw new Error("The file changed while it was loading. Open it again.");
    }
    parts.push(Uint8Array.from(atob(slice.bytes), (ch) => ch.charCodeAt(0)));
    offset = slice.nextOffset;
    onProgress?.(offset ?? slice.totalBytes, slice.totalBytes);
  }
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.length;
  }
  return { bytes, mimeType: first?.mimeType ?? "" };
}
