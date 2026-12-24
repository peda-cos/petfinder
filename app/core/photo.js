// Deterministic canvas/photo diagnostics (M2). Pure ES module: takes pixel
// buffers; mirrors src/features.py image_canvas_features. No ML ranker claimed.

import { resampleRgb, dhashFromPixels, popcountHex } from './dhash.js';

export const IMAGE_FEATURE_NAMES = [
  'width', 'height', 'aspect_ratio', 'brightness_mean', 'brightness_std',
  'contrast_p95_p5', 'sharpness', 'dark_fraction', 'bright_fraction',
  'center_brightness', 'edge_brightness', 'center_edge_ratio',
  'saturation_mean', 'colorfulness', 'dhash_popcount',
];

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * (p / 100);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function mean(arr) {
  let s = 0; for (let i = 0; i < arr.length; i++) s += arr[i];
  return arr.length ? s / arr.length : 0;
}

function variance(arr, m) {
  if (arr.length === 0) return 0;
  let s = 0; for (let i = 0; i < arr.length; i++) { const d = arr[i] - m; s += d * d; }
  return s / arr.length;
}

export function imageCanvasFeatures(pixels, width, height, options = {}) {
  const stride = options.stride || 4;
  const maxEdge = options.maxEdgePx || 256;
  const darkThreshold = options.darkThreshold ?? 60.0;
  const blurThreshold = options.blurThreshold ?? 10.0;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new Error('image must have positive dimensions');
  }
  const scale = Math.min(1.0, maxEdge / Math.max(width, height));
  const dw = Math.max(1, Math.round(width * scale));
  const dh = Math.max(1, Math.round(height * scale));
  const rgb = resampleRgb(pixels, width, height, dw, dh, stride, 0, 3);
  const n = dw * dh;
  const luma = new Float64Array(n);
  const rg = new Float64Array(n);
  const yb = new Float64Array(n);
  const sat = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const r = rgb[i * 3], g = rgb[i * 3 + 1], b = rgb[i * 3 + 2];
    luma[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    rg[i] = r - g;
    yb[i] = 0.5 * (r + g) - b;
    sat[i] = (Math.max(r, g, b) - Math.min(r, g, b)) / 255.0;
  }
  const lumaMean = mean(luma);
  const lumaStd = Math.sqrt(variance(luma, lumaMean));
  const sorted = Float64Array.from(luma).sort();
  const p95 = percentile(sorted, 95);
  const p5 = percentile(sorted, 5);
  let gx = 0.0, gy = 0.0;
  if (dw > 1) {
    let s = 0.0;
    for (let y = 0; y < dh; y++) for (let x = 0; x < dw - 1; x++) s += Math.abs(luma[y * dw + x + 1] - luma[y * dw + x]);
    gx = s / (dh * (dw - 1));
  }
  if (dh > 1) {
    let s = 0.0;
    for (let y = 0; y < dh - 1; y++) for (let x = 0; x < dw; x++) s += Math.abs(luma[(y + 1) * dw + x] - luma[y * dw + x]);
    gy = s / ((dh - 1) * dw);
  }
  const sharpness = 0.5 * (gx + gy);
  let darkCount = 0, brightCount = 0;
  for (let i = 0; i < n; i++) {
    if (luma[i] < darkThreshold) darkCount++;
    if (luma[i] > 205.0) brightCount++;
  }
  const cy0 = Math.floor(dh / 4);
  const cy1 = Math.max(cy0 + 1, dh - cy0);
  const cx0 = Math.floor(dw / 4);
  const cx1 = Math.max(cx0 + 1, dw - cx0);
  let centerSum = 0, centerCount = 0, edgeSum = 0, edgeCount = 0;
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const v = luma[y * dw + x];
      if (y >= cy0 && y < cy1 && x >= cx0 && x < cx1) { centerSum += v; centerCount++; }
      else { edgeSum += v; edgeCount++; }
    }
  }
  const center = centerCount ? centerSum / centerCount : lumaMean;
  const edge = edgeCount ? edgeSum / edgeCount : lumaMean;
  const rgMean = mean(rg), ybMean = mean(yb);
  const colorfulness = Math.sqrt(variance(rg, rgMean) + variance(yb, ybMean));
  const dhashHex = dhashFromPixels(pixels, width, height, stride);
  const features = {
    width: Number(width),
    height: Number(height),
    aspect_ratio: height ? width / height : 0.0,
    brightness_mean: lumaMean,
    brightness_std: lumaStd,
    contrast_p95_p5: p95 - p5,
    sharpness,
    dark_fraction: darkCount / n,
    bright_fraction: brightCount / n,
    center_brightness: center,
    edge_brightness: edge,
    center_edge_ratio: center / (edge + 1e-9),
    saturation_mean: mean(sat),
    colorfulness,
    dhash_popcount: popcountHex(dhashHex) / 64.0,
  };
  return {
    features,
    dhashHex,
    isDark: features.brightness_mean < darkThreshold,
    isBlurry: features.sharpness < blurThreshold,
    isLowResolution: width < 400 || height < 400,
    darkThreshold,
    blurThreshold,
  };
}
