// Upload boundary validation (pure, testable without DOM).

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export function validateUploadMeta({ name, size, type }) {
  if (!name || typeof name !== 'string') {
    return { ok: false, code: 'missing_name', message: 'Choose an image file to continue.' };
  }
  if (!Number.isFinite(size) || size <= 0) {
    return { ok: false, code: 'empty_file', message: 'That file is empty.' };
  }
  if (size > MAX_UPLOAD_BYTES) {
    return {
      ok: false,
      code: 'too_large',
      message: `That file is ${(size / (1024 * 1024)).toFixed(1)} MB. Please use an image up to 10 MB.`,
    };
  }
  return { ok: true, code: 'ok', message: 'File size OK.', type: type || '' };
}

/** Magic-byte sniff so a renamed .txt/.jpg is rejected before decoding. */
export function sniffImageMagic(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'png';
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 &&
      (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
  return null;
}

export function dwellBucket(ms) {
  if (!Number.isFinite(ms)) return '5s_30s';
  if (ms < 1000) return 'lt_1s';
  if (ms < 5000) return '1s_5s';
  if (ms < 30000) return '5s_30s';
  return 'gt_30s';
}

export function tapBucket(count) {
  if (!Number.isFinite(count) || count <= 3) return '0_3';
  if (count <= 10) return '4_10';
  if (count <= 30) return '11_30';
  return 'gt_30';
}

export function velocityBucket(count) {
  if (!Number.isFinite(count) || count <= 1) return '0_1';
  if (count <= 5) return '2_5';
  if (count <= 20) return '6_20';
  return 'gt_20';
}
