// Deterministic, fully synthetic pet illustrations rendered as RGBA pixels.
// Public build ships zero starter photos; these are generated on-device.

function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
function mix(a, b, t) { return a + (b - a) * t; }

function ellipse(dx, dy, rx, ry) {
  return (dx * dx) / (rx * rx) + (dy * dy) / (ry * ry) <= 1.0;
}

function triangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

export function renderSyntheticPet(variant = 'catA', width = 160, height = 160) {
  const data = new Uint8ClampedArray(width * height * 4);
  const isDog = variant === 'dogB';
  const isAngle = variant === 'catA2';
  const cx = width * (isDog ? 0.34 : (isAngle ? 0.55 : 0.50));
  const cy = height * (isDog ? 0.66 : (isAngle ? 0.53 : 0.55));
  const headRx = width * (isDog ? 0.23 : (isAngle ? 0.27 : 0.29));
  const headRy = height * (isDog ? 0.21 : (isAngle ? 0.24 : 0.26));
  const bgTop = isDog ? [78, 110, 96] : [244, 228, 204];
  const bgBot = isDog ? [162, 182, 152] : [228, 208, 178];
  const fur = isDog ? [188, 146, 100] : [216, 150, 84];
  const furDark = isDog ? [124, 92, 60] : [164, 96, 48];
  const furLight = isDog ? [226, 196, 158] : [244, 206, 160];
  const bright = isAngle ? 8 : 0;
  for (let y = 0; y < height; y++) {
    const ty = y / (height - 1 || 1);
    for (let x = 0; x < width; x++) {
      const tx = x / (width - 1 || 1);
      let r = mix(bgTop[0], bgBot[0], ty);
      let g = mix(bgTop[1], bgBot[1], ty);
      let b = mix(bgTop[2], bgBot[2], ty);
      // subtle warm vignette + deterministic grain + texture
      const vx = (tx - 0.5) * 2, vy = (ty - 0.5) * 2;
      const vig = clamp(1.0 - 0.12 * (vx * vx + vy * vy), 0.75, 1.0);
      r *= vig; g *= vig; b *= vig;
      const grain = ((x * 37 + y * 91 + x * y * 7) % 11) - 5;
      r += grain * 0.5; g += grain * 0.5; b += grain * 0.5;
      const tex = isDog ? (((x % 18) < 9 ? 18 : -18)) : (((x + y) & 1) ? 7 : -7);
      r += tex; g += tex; b += tex * 0.6;

      const dx = x - cx, dy = y - cy;
      let inHead = ellipse(dx, dy, headRx, headRy);
      // ears
      const earL = triangle(x, y, cx - headRx * 0.78, cy - headRy * 0.35, cx - headRx * 0.52, cy - headRy * 1.28, cx - headRx * 0.12, cy - headRy * 0.72);
      const earR = triangle(x, y, cx + headRx * 0.78, cy - headRy * 0.35, cx + headRx * 0.52, cy - headRy * 1.28, cx + headRx * 0.12, cy - headRy * 0.72);
      let inEar = earL || earR;
      if (isDog && inEar) inEar = ellipse(dx - (dx < 0 ? -headRx * 0.55 : headRx * 0.55), dy, headRx * 0.26, headRy * 0.55) || inEar;
      if (inHead || inEar) {
        let fr = fur[0], fg = fur[1], fb = fur[2];
        if (inEar && !isDog) { fr = furDark[0]; fg = furDark[1]; fb = furDark[2]; }
        // muzzle
        if (ellipse(dx, dy - headRy * 0.30, headRx * 0.46, headRy * 0.36)) {
          fr = furLight[0]; fg = furLight[1]; fb = furLight[2];
        }
        // forehead stripes (cat) / patch (dog)
        if (!isDog && inHead && Math.abs(dx) < headRx * 0.07 && dy > -headRy * 0.95 && dy < -headRy * 0.15) {
          fr = furDark[0]; fg = furDark[1]; fb = furDark[2];
        }
        if (isDog && inHead && ellipse(dx - headRx * 0.40, dy + headRy * 0.05, headRx * 0.30, headRy * 0.36)) {
          fr = furDark[0]; fg = furDark[1]; fb = furDark[2];
        }
        // eyes
        const eyeY = cy - headRy * 0.12;
        const eyeDx = headRx * 0.42;
        const eyeL = ellipse(x - (cx - eyeDx), y - eyeY, headRx * 0.13, headRy * 0.15);
        const eyeR = ellipse(x - (cx + eyeDx), y - eyeY, headRx * 0.13, headRy * 0.15);
        if (eyeL || eyeR) { fr = 34; fg = 32; fb = 28; }
        if (ellipse(x - (cx - eyeDx) + 2, y - eyeY + 2, headRx * 0.045, headRy * 0.05) ||
            ellipse(x - (cx + eyeDx) + 2, y - eyeY + 2, headRx * 0.045, headRy * 0.05)) {
          fr = 244; fg = 240; fb = 230;
        }
        // nose
        if (ellipse(dx, dy - headRy * 0.26, headRx * 0.14, headRy * 0.10)) {
          fr = isDog ? 48 : 196; fg = isDog ? 40 : 104; fb = isDog ? 34 : 96;
        }
        // whiskers
        if (!isDog && dy > headRy * 0.18 && dy < headRy * 0.35 && Math.abs(dx) > headRx * 0.30 && Math.abs(dx) < headRx * 0.70) {
          fr = 250; fg = 244; fb = 230;
        }
        r = fr; g = fg; b = fb;
      }
      // soft collar strip at bottom for dog
      if (isDog && y > cy + headRy * 0.78 && y < cy + headRy * 1.02 && Math.abs(dx) < headRx * 0.62) {
        r = 62; g = 104; b = 78;
      }
      r = clamp(r + bright, 0, 255);
      g = clamp(g + bright, 0, 255);
      b = clamp(b + bright, 0, 255);
      const i = (y * width + x) * 4;
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
    }
  }
  return { width, height, data };
}
