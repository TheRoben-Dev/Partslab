/** Downscale photos before storing/syncing: long edge ≤ 2048 px, JPEG q0.85, EXIF-rotated. */
export async function prepareUpload(file: File): Promise<{ bytes: ArrayBuffer; mime: string; name: string }> {
  if (!file.type.startsWith('image/') || file.type === 'image/svg+xml' || file.type === 'image/gif') {
    return { bytes: await file.arrayBuffer(), mime: file.type || 'application/octet-stream', name: file.name };
  }
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, 2048 / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 1.5 * 1024 * 1024) {
      bmp.close();
      return { bytes: await file.arrayBuffer(), mime: file.type, name: file.name };
    }
    const canvas = new OffscreenCanvas(Math.round(bmp.width * scale), Math.round(bmp.height * scale));
    canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close();
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    return { bytes: await blob.arrayBuffer(), mime: 'image/jpeg', name: file.name.replace(/\.\w+$/, '') + '.jpg' };
  } catch {
    return { bytes: await file.arrayBuffer(), mime: file.type, name: file.name };
  }
}
