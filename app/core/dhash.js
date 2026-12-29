// Exact contract dHash: 9x8 separable triangle/bilinear resample, sRGB luma-601,
// left < right, 64 bits. Matches Pillow Image.resize(..., BILINEAR) bit-for-bit.
// Pure ES module: takes RGBA/RGB pixel buffers, no DOM, no fs.

function filterWeights(inSize, outSize) {
  const scale = inSize / outSize;
  const filterscale = Math.max(scale, 1.0);
  const support = filterscale;
  const list = [];
  for (let o = 0; o < outSize; o++) {
    const center = (o + 0.5) * scale;
    let xmin = Math.trunc(center - support + 0.5);
    if (xmin < 0) xmin = 0;
    let xmax = Math.trunc(center + support + 0.5);
    if (xmax > inSize) xmax = inSize;
    const count = Math.max(0, xmax - xmin);
    const w = new Float64Array(count);
    let sum = 0.0;
    for (let i = 0; i < count; i++) {
      const arg = Math.abs((i + xmin - center + 0.5) / filterscale);
      const val = arg < 1.0 ? 1.0 - arg : 0.0;
      w[i] = val;
      sum += val;
    }
    if (sum > 0) for (let i = 0; i < count; i++) w[i] /= sum;
    list.push({ start: xmin, weights: w });
  }
  return list;
}

function clip8(ss) {
  const v = Math.trunc(ss + 0.5);
  return v < 0 ? 0 : (v > 255 ? 255 : v);
}

/**
 * Resample RGB pixels (separable, Pillow-compatible) from sw x sh to dw x dh.
 * Pixel indexing: src[(y*sw + x)*stride + channelOffset + c].
 */
export function resampleRgb(src, sw, sh, dw, dh, stride = 3, channelOffset = 0, channels = 3) {
  const wx = filterWeights(sw, dw);
  const tmp = new Uint8Array(dw * sh * channels);
  for (let y = 0; y < sh; y++) {
    const rowBase = y * sw * stride + channelOffset;
    for (let x = 0; x < dw; x++) {
      const fw = wx[x];
      const start = fw.start;
      const w = fw.weights;
      const outBase = (y * dw + x) * channels;
      for (let c = 0; c < channels; c++) {
        let ss = 0.0;
        for (let i = 0; i < w.length; i++) {
          ss += src[rowBase + (start + i) * stride + c] * w[i];
        }
        tmp[outBase + c] = clip8(ss);
      }
    }
  }
  const wy = filterWeights(sh, dh);
  const out = new Uint8Array(dw * dh * channels);
  for (let y = 0; y < dh; y++) {
    const fy = wy[y];
    const start = fy.start;
    const w = fy.weights;
    for (let x = 0; x < dw; x++) {
      const outBase = (y * dw + x) * channels;
      for (let c = 0; c < channels; c++) {
        let ss = 0.0;
        for (let i = 0; i < w.length; i++) {
          ss += tmp[((start + i) * dw + x) * channels + c] * w[i];
        }
        out[outBase + c] = clip8(ss);
      }
    }
  }
  return out;
}

function luma601(r, g, b) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/** 64-bit dHash as BigInt from RGB pixel buffer. */
function dhashBitsFromRgb(rgb, width, height, stride = 3, channelOffset = 0) {
  const small = resampleRgb(rgb, width, height, 9, 8, stride, channelOffset, 3);
  let val = 0n;
  for (let y = 0; y < 8; y++) {
    let prev = null;
    for (let x = 0; x < 9; x++) {
      const i = (y * 9 + x) * 3;
      const l = luma601(small[i], small[i + 1], small[i + 2]);
      if (prev !== null) val = (val << 1n) | (l > prev ? 1n : 0n);
      prev = l;
    }
  }
  return val;
}

/** 64-bit dHash as 16-char lowercase hex from RGBA (or RGB) pixels. */
export function dhashFromPixels(pixels, width, height, stride = 4) {
  const bits = dhashBitsFromRgb(pixels, width, height, stride, 0);
  return bits.toString(16).padStart(16, '0');
}

function hexBits(hex, label) {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]{1,16}$/.test(hex)) {
    throw new Error(label + ' must be 1..16 hex chars');
  }
  return BigInt('0x' + hex);
}

export function hammingDistanceHex(a, b) {
  let x = hexBits(a, 'a') ^ hexBits(b, 'b');
  let count = 0;
  while (x > 0n) {
    x &= x - 1n;
    count++;
  }
  return count;
}

export function popcountHex(hex) {
  let x = hexBits(hex, 'hex');
  let count = 0;
  while (x > 0n) { x &= x - 1n; count++; }
  return count;
}
