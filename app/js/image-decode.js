// Browser-only image decoding (canvas/ImageBitmap). Pixel math lives in core/.
import { validateUploadMeta, sniffImageMagic } from '../core/upload.js';

function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export async function decodeImageFile(file) {
  const meta = validateUploadMeta({ name: file.name, size: file.size, type: file.type });
  if (!meta.ok) {
    const err = new Error(meta.message);
    err.code = meta.code;
    throw err;
  }
  const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const magic = sniffImageMagic(head);
  if (!magic) {
    const err = new Error('That file is not a readable image (header check failed). A text file renamed .jpg cannot be processed.');
    err.code = 'not_image';
    throw err;
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    try {
      bitmap = await decodeViaImg(file);
    } catch {
      const err = new Error('The image could not be decoded in this browser. Try a JPEG or PNG photo.');
      err.code = 'decode_failed';
      throw err;
    }
  }
  const width = bitmap.width, height = bitmap.height;
  if (!width || !height) {
    const err = new Error('The image has no readable pixels.');
    err.code = 'decode_failed';
    throw err;
  }
  const canvas = makeCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  if (bitmap.close) bitmap.close();
  const imageData = ctx.getImageData(0, 0, width, height);
  return { width, height, data: imageData.data, fileMeta: meta };
}

function decodeViaImg(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode failed')); };
    img.src = url;
  });
}

export function pixelsToDataUrl(pixels, width, height) {
  const canvas = makeCanvas(width, height);
  const ctx = canvas.getContext('2d');
  const data = new Uint8ClampedArray(pixels.buffer ? pixels.buffer : pixels, pixels.byteOffset || 0, pixels.byteLength || pixels.length);
  ctx.putImageData(new ImageData(data, width, height), 0, 0);
  if (canvas.convertToBlob) {
    return canvas.convertToBlob({ type: 'image/png' }).then(blob => URL.createObjectURL(blob));
  }
  return Promise.resolve(canvas.toDataURL('image/png'));
}
