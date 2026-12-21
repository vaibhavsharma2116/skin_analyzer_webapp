import type { SkinAnalysisResult } from "./skin-analysis.functions";

export interface SkinProjectionSet {
  week8: string;
  week12: string;
  isProcessed: boolean;
}

interface ConcernWeights {
  pigmentation: number;
  darkCircles: number;
  redness: number;
}

interface FaceGeometry {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  leftEyeX: number;
  rightEyeX: number;
  underEyeY: number;
  eyeRx: number;
  eyeRy: number;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

/**
 * Derive targeted treatment strengths from the user's AI-detected skin concerns.
 */
function deriveConcernWeights(concerns?: SkinAnalysisResult["concerns"] | null): ConcernWeights {
  const names = (concerns ?? []).map((c) => c.name.toLowerCase());
  const has = (keywords: string[]) => names.some((n) => keywords.some((k) => n.includes(k)));

  return {
    pigmentation: has([
      "pigment",
      "spot",
      "melasma",
      "tan",
      "uneven",
      "dull",
      "pih",
      "freckle",
      "mark",
    ])
      ? 1.0
      : 0.78,
    darkCircles: has(["dark circle", "under", "eye", "puff", "tired", "hollow"]) ? 1.0 : 0.85,
    redness: has(["acne", "blemish", "red", "pie", "rosacea", "inflam", "sensit", "bump"])
      ? 1.0
      : 0.72,
  };
}

/**
 * Exact O(N) separable sliding-window box blur on a single-channel Float32Array.
 */
function boxBlurChannel(
  src: Float32Array,
  width: number,
  height: number,
  radius: number,
): Float32Array {
  const temp = new Float32Array(src.length);
  const dst = new Float32Array(src.length);
  const r = Math.max(1, Math.min(Math.floor(Math.min(width, height) / 2), Math.round(radius)));

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width;
    let sum = 0;
    let count = 0;
    const initEnd = Math.min(width - 1, r - 1);
    for (let x = 0; x <= initEnd; x++) {
      sum += src[rowOffset + x];
      count++;
    }
    for (let x = 0; x < width; x++) {
      const addIdx = x + r;
      if (addIdx < width) {
        sum += src[rowOffset + addIdx];
        count++;
      }
      const remIdx = x - r - 1;
      if (remIdx >= 0) {
        sum -= src[rowOffset + remIdx];
        count--;
      }
      temp[rowOffset + x] = count > 0 ? sum / count : src[rowOffset + x];
    }
  }

  for (let x = 0; x < width; x++) {
    let sum = 0;
    let count = 0;
    const initEnd = Math.min(height - 1, r - 1);
    for (let y = 0; y <= initEnd; y++) {
      sum += temp[y * width + x];
      count++;
    }
    for (let y = 0; y < height; y++) {
      const addIdx = y + r;
      if (addIdx < height) {
        sum += temp[addIdx * width + x];
        count++;
      }
      const remIdx = y - r - 1;
      if (remIdx >= 0) {
        sum -= temp[remIdx * width + x];
        count--;
      }
      dst[y * width + x] = count > 0 ? sum / count : temp[y * width + x];
    }
  }

  return dst;
}

/**
 * Normalized masked blur: averages ONLY pixels inside `mask`, preventing bright windows,
 * background walls, clothes, or dark hair/beard from bleeding into facial skin tone maps.
 */
function maskedSmoothChannel(
  src: Float32Array,
  mask: Float32Array,
  denBlurred: Float32Array,
  width: number,
  height: number,
  radius: number,
): Float32Array {
  const weighted = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    weighted[i] = src[i] * mask[i];
  }
  const num = boxBlurChannel(
    boxBlurChannel(weighted, width, height, radius),
    width,
    height,
    radius,
  );
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i++) {
    out[i] = denBlurred[i] > 0.025 ? num[i] / denBlurred[i] : src[i];
  }
  return out;
}

/**
 * Dynamically locate the user's face region and sample their baseline healthy facial skin tone.
 */
function analyzeFaceAndSkinTone(
  rCh: Float32Array,
  gCh: Float32Array,
  bCh: Float32Array,
  yCh: Float32Array,
  cbCh: Float32Array,
  crCh: Float32Array,
  width: number,
  height: number,
) {
  const xMin = Math.floor(width * 0.14);
  const xMax = Math.floor(width * 0.86);
  const yMin = Math.floor(height * 0.12);
  const yMax = Math.floor(height * 0.82);

  let weightedX = 0;
  let weightedY = 0;
  let totalWeight = 0;

  for (let y = yMin; y < yMax; y += 4) {
    for (let x = xMin; x < xMax; x += 4) {
      const i = y * width + x;
      const lum = yCh[i];
      const cb = cbCh[i];
      const cr = crCh[i];
      if (lum > 42 && lum < 236 && cb >= 77 && cb <= 130 && cr >= 132 && cr <= 178) {
        const centerPrior =
          1 -
          0.35 *
            Math.hypot((x - width * 0.5) / (width * 0.5), (y - height * 0.48) / (height * 0.5));
        const w = Math.max(0.1, centerPrior);
        weightedX += x * w;
        weightedY += y * w;
        totalWeight += w;
      }
    }
  }

  let cx = width * 0.5;
  let cy = height * 0.48;
  if (totalWeight > 30) {
    cx = Math.max(width * 0.32, Math.min(width * 0.68, weightedX / totalWeight));
    cy = Math.max(height * 0.32, Math.min(height * 0.64, weightedY / totalWeight));
  }

  const rx = width * 0.32;
  const ry = height * 0.31;

  // Sample core cheek/nose skin around detected center
  const sampleRx = width * 0.15;
  const sampleRy = height * 0.14;
  let sumY = 0;
  let sumCb = 0;
  let sumCr = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;

  for (
    let y = Math.max(2, Math.floor(cy - sampleRy));
    y < Math.min(height - 2, Math.floor(cy + sampleRy));
    y += 2
  ) {
    for (
      let x = Math.max(2, Math.floor(cx - sampleRx));
      x < Math.min(width - 2, Math.floor(cx + sampleRx));
      x += 2
    ) {
      const i = y * width + x;
      const lum = yCh[i];
      const cb = cbCh[i];
      const cr = crCh[i];
      if (lum > 48 && lum < 232 && cb >= 76 && cb <= 132 && cr >= 131 && cr <= 178) {
        sumY += lum;
        sumCb += cb;
        sumCr += cr;
        sumR += rCh[i];
        sumG += gCh[i];
        sumB += bCh[i];
        count++;
      }
    }
  }

  const ref =
    count >= 35
      ? {
          refY: sumY / count,
          refCb: sumCb / count,
          refCr: sumCr / count,
          refR: sumR / count,
          refG: sumG / count,
          refB: sumB / count,
          valid: true,
        }
      : {
          refY: 135,
          refCb: 112,
          refCr: 146,
          refR: 165,
          refG: 128,
          refB: 108,
          valid: false,
        };

  // Detect eye row (skipping high eyebrow arch so we lock on eyes/lashline cleanly)
  const eyeSearchTop = Math.max(4, Math.floor(cy - ry * 0.25));
  const eyeSearchBottom = Math.min(height - 4, Math.floor(cy + ry * 0.04));
  let bestEyeRow = Math.round(cy - ry * 0.14);
  let bestRowScore = -1;

  for (let y = eyeSearchTop; y < eyeSearchBottom; y += 2) {
    const lx1 = Math.max(2, Math.floor(cx - rx * 0.54));
    const lx2 = Math.max(lx1 + 2, Math.floor(cx - rx * 0.16));
    const rx1 = Math.min(width - 4, Math.floor(cx + rx * 0.16));
    const rx2 = Math.min(width - 2, Math.floor(cx + rx * 0.54));

    let lDark = 0;
    let rDark = 0;
    for (let x = lx1; x < lx2; x += 2) {
      const i = y * width + x;
      if (yCh[i] < ref.refY * 0.72) lDark += ref.refY - yCh[i];
    }
    for (let x = rx1; x < rx2; x += 2) {
      const i = y * width + x;
      if (yCh[i] < ref.refY * 0.72) rDark += ref.refY - yCh[i];
    }
    const score = Math.min(lDark, rDark) * 2 + (lDark + rDark) * 0.25;
    if (score > bestRowScore) {
      bestRowScore = score;
      bestEyeRow = y;
    }
  }

  const face: FaceGeometry = {
    cx,
    cy,
    rx,
    ry,
    leftEyeX: cx - rx * 0.34,
    rightEyeX: cx + rx * 0.34,
    underEyeY: bestEyeRow + ry * 0.155,
    eyeRx: rx * 0.28,
    eyeRy: ry * 0.16,
  };

  return { face, ref };
}

/**
 * Build strict facial skin protection masks excluding background, shirt, hair,
 * beard, mustache, eyes, eyebrows, nostrils, and lips.
 */
function buildProtectedSkinMask(
  rCh: Float32Array,
  gCh: Float32Array,
  yCh: Float32Array,
  cbCh: Float32Array,
  crCh: Float32Array,
  width: number,
  height: number,
  face: FaceGeometry,
  ref: { refY: number; refCb: number; refCr: number; valid: boolean },
): { mask: Float32Array; underEyeMask: Float32Array } {
  const n = width * height;
  const rawMask = new Float32Array(n);
  const rawUnderEye = new Float32Array(n);

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;

      const dxF = (x - face.cx) / face.rx;
      const dyF = (y - face.cy) / face.ry;
      const dFace = Math.sqrt(dxF * dxF + dyF * dyF);
      if (dFace >= 1.1) continue;
      const spatialWeight = 1 - smoothstep(0.7, 1.1, dFace);

      const cb = cbCh[i];
      const cr = crCh[i];
      const lum = yCh[i];
      if (cb < 74 || cb > 134 || cr < 130 || cr > 180) continue;

      const dChroma = Math.hypot(cb - ref.refCb, cr - ref.refCr);
      const chromaWeight = 1 - smoothstep(ref.valid ? 14 : 20, ref.valid ? 29 : 36, dChroma);
      if (chromaWeight <= 0.01) continue;

      // Protect dark hair, mustache, beard stubble, eyebrows, pupils, eyelashes, and deep nostrils
      const darkThreshold = Math.max(38, ref.refY * 0.68);
      const lumWeight = smoothstep(darkThreshold * 0.78, darkThreshold * 1.18, lum);

      // Protect lips
      const inLipBox =
        x > face.cx - face.rx * 0.34 &&
        x < face.cx + face.rx * 0.34 &&
        y > face.cy + face.ry * 0.22 &&
        y < face.cy + face.ry * 0.62;
      let lipProtect = 1;
      if (inLipBox) {
        const rednessRatio = (rCh[i] - gCh[i]) / Math.max(20, lum);
        lipProtect = 1 - smoothstep(0.22, 0.38, rednessRatio);
      }

      // Edge guard: keeps eye outlines, eyelashes, nostril edges, beard strands untouched
      const gx = Math.abs(yCh[i + 1] - yCh[i - 1]);
      const gy = Math.abs(yCh[i + width] - yCh[i - width]);
      const edgeProtect = 1 - smoothstep(18, 46, gx + gy);

      rawMask[i] = spatialWeight * chromaWeight * lumWeight * lipProtect * edgeProtect;

      const dLeft = Math.hypot((x - face.leftEyeX) / face.eyeRx, (y - face.underEyeY) / face.eyeRy);
      const dRight = Math.hypot(
        (x - face.rightEyeX) / face.eyeRx,
        (y - face.underEyeY) / face.eyeRy,
      );
      const dEye = Math.min(dLeft, dRight);
      if (dEye < 1.15) {
        const eyeSpatial = 1 - smoothstep(0.35, 1.15, dEye);
        rawUnderEye[i] = eyeSpatial * spatialWeight * lumWeight * edgeProtect;
      }
    }
  }

  return {
    mask: boxBlurChannel(rawMask, width, height, 2),
    underEyeMask: boxBlurChannel(rawUnderEye, width, height, 3),
  };
}

/**
 * 100% SHARPNESS-LOCK PROJECTION RENDERER:
 * Never replaces sharp original pixels with blurred averages (eliminates all Vaseline/haze blur).
 * Instead computes smooth multiplicative luminance gain + chroma-only tone balancing so
 * pores, micro-texture, hair, mustache, and edges remain 100% razor-sharp!
 */
function renderSharpToneProjection(
  sourceData: ImageData,
  rSkinWide: Float32Array,
  gSkinWide: Float32Array,
  bSkinWide: Float32Array,
  ySkinMid: Float32Array,
  ySkinWide: Float32Array,
  ySkinMacro: Float32Array,
  skinMask: Float32Array,
  underEyeMask: Float32Array,
  ref: { refR: number; refG: number; refB: number; refY: number },
  weights: ConcernWeights,
  stageFactor: number, // ~0.64 for 8 weeks, ~0.95 for 12 weeks
): string {
  const { width, height, data } = sourceData;
  const outCanvas = document.createElement("canvas");
  outCanvas.width = width;
  outCanvas.height = height;
  const ctx = outCanvas.getContext("2d");
  if (!ctx) return "";

  const outImg = ctx.createImageData(width, height);
  const out = outImg.data;
  const total = width * height;

  // Healthy reference chroma proportions
  const refSum = Math.max(30, ref.refR + ref.refG + ref.refB);
  const refNormR = ref.refR / refSum;
  const refNormG = ref.refG / refSum;
  const refNormB = ref.refB / refSum;

  const spotLiftStrength = clamp01(0.68 * stageFactor * weights.pigmentation);
  const underEyeLiftStrength = clamp01(0.62 * stageFactor * weights.darkCircles);
  const rednessStrength = clamp01(0.68 * stageFactor * weights.redness);
  const chromaAlignStrength = clamp01(0.42 * stageFactor * weights.pigmentation);

  for (let i = 0; i < total; i++) {
    const idx = i * 4;
    const origR = data[idx];
    const origG = data[idx + 1];
    const origB = data[idx + 2];
    const alpha = data[idx + 3];

    const m = skinMask[i];
    if (m <= 0.015) {
      out[idx] = origR;
      out[idx + 1] = origG;
      out[idx + 2] = origB;
      out[idx + 3] = alpha;
      continue;
    }

    const origY = 0.299 * origR + 0.587 * origG + 0.114 * origB;
    if (origY < 16) {
      out[idx] = origR;
      out[idx + 1] = origG;
      out[idx + 2] = origB;
      out[idx + 3] = alpha;
      continue;
    }

    // Highlight guard prevents already bright areas from clipping white
    const highlightGuard = 1 - smoothstep(182, 232, origY);

    // Smooth Gain Field: compute luminance gain from MID-scale skin tone (NOT origY)
    // so fine pores, grain, and 3D contours retain 100.0% of their original micro-contrast!
    const midY = Math.max(20, ySkinMid[i]);
    let targetMidY = midY;

    // 1. Dark-spot & localized hyperpigmentation patch lifting (patches > ~6px)
    const localDeficit = ySkinWide[i] - midY;
    if (localDeficit > 4) {
      const ratio = clamp01((localDeficit - 4) / 22) * spotLiftStrength;
      targetMidY += localDeficit * ratio * highlightGuard;
    }

    // 2. Targeted under-eye dark circle lift toward healthy cheek brightness
    const eyeW = underEyeMask[i];
    if (eyeW > 0.02) {
      const healthyCheekY = Math.max(ySkinMacro[i], ref.refY * 0.96);
      const eyeDeficit = healthyCheekY - targetMidY;
      if (eyeDeficit > 3) {
        const sev = clamp01(eyeDeficit / 32);
        targetMidY +=
          eyeDeficit * eyeW * underEyeLiftStrength * (0.45 + 0.55 * sev) * highlightGuard;
      }
    }

    // Apply smooth multiplicative luminance gain -> ZERO pore blurring, ZERO contour washout!
    const rawGain = targetMidY / midY;
    const clampedGain = Math.max(1.0, Math.min(1.26, rawGain));
    const gain = 1 + (clampedGain - 1) * m;

    let r = origR * gain;
    let g = origG * gain;
    let b = origB * gain;

    // 3. Chroma-only dark spot & under-eye hue balancing (triggered ONLY on pigmented/eye zones)
    const curSum = r + g + b;
    if (curSum > 20 && (localDeficit > 4 || eyeW > 0.1)) {
      const targetColorSum = Math.max(30, rSkinWide[i] + gSkinWide[i] + bSkinWide[i]);
      const localNormR = rSkinWide[i] / targetColorSum;
      const localNormG = gSkinWide[i] / targetColorSum;
      const localNormB = bSkinWide[i] / targetColorSum;

      const eyeHueMix = eyeW * 0.45;
      const idealNormR = localNormR * (1 - eyeHueMix) + refNormR * eyeHueMix;
      const idealNormG = localNormG * (1 - eyeHueMix) + refNormG * eyeHueMix;
      const idealNormB = localNormB * (1 - eyeHueMix) + refNormB * eyeHueMix;

      const curNormR = r / curSum;
      const curNormG = g / curSum;
      const curNormB = b / curSum;

      const zoneTrigger = Math.max(clamp01((localDeficit - 4) / 14), eyeW);
      const hueShift = m * Math.min(0.42, chromaAlignStrength * zoneTrigger);

      r = curSum * (curNormR + (idealNormR - curNormR) * hueShift);
      g = curSum * (curNormG + (idealNormG - curNormG) * hueShift);
      b = curSum * (curNormB + (idealNormB - curNormB) * hueShift);
    }

    // 5. Luminance-preserving acne & redness neutralization (sharpness 100% untouched)
    const refRedMargin = ref.refR - 0.5 * (ref.refG + ref.refB);
    const wideRedMargin = rSkinWide[i] - 0.5 * (gSkinWide[i] + bSkinWide[i]);
    const curRedMargin = r - 0.5 * (g + b);
    const redExcess = curRedMargin - Math.max(refRedMargin + 3, wideRedMargin + 2);
    if (redExcess > 2.5) {
      const calm = m * clamp01(redExcess / 24) * rednessStrength;
      // Preserve luminance Y (0.299dR + 0.587dG + 0.114dB ≈ 0)
      const deltaR = -redExcess * calm * 0.62;
      const deltaG = -deltaR * 0.45;
      const deltaB = -deltaR * 0.19;
      r += deltaR;
      g += deltaG;
      b += deltaB;
    }

    out[idx] = clampByte(Math.round(r));
    out[idx + 1] = clampByte(Math.round(g));
    out[idx + 2] = clampByte(Math.round(b));
    out[idx + 3] = alpha;
  }

  ctx.putImageData(outImg, 0, 0);
  return outCanvas.toDataURL("image/jpeg", 0.94);
}

/**
 * Generate Week 8 and Week 12 target preview images purely client-side on HTML5 Canvas
 * with 100% Sharpness-Lock (zero blur, zero background washout) targeting dark circles,
 * pigmentation, uneven tone, and redness.
 */
export async function generateSkinProjections(
  imageSrc: string,
  concerns?: SkinAnalysisResult["concerns"] | null,
): Promise<SkinProjectionSet> {
  if (typeof window === "undefined" || typeof document === "undefined" || !imageSrc) {
    return { week8: imageSrc, week12: imageSrc, isProcessed: false };
  }

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      if (!imageSrc.startsWith("data:")) {
        el.crossOrigin = "anonymous";
      }
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to load image for projection"));
      el.src = imageSrc;
    });

    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) {
      return { week8: imageSrc, week12: imageSrc, isProcessed: false };
    }

    // Match 768px capture resolution 1:1 so Before & After have identical crispness
    const maxDim = 768;
    const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
    const width = Math.max(64, Math.round(srcW * scale));
    const height = Math.max(64, Math.round(srcH * scale));

    const workCanvas = document.createElement("canvas");
    workCanvas.width = width;
    workCanvas.height = height;
    const workCtx = workCanvas.getContext("2d", { willReadFrequently: true });
    if (!workCtx) {
      return { week8: imageSrc, week12: imageSrc, isProcessed: false };
    }

    workCtx.drawImage(img, 0, 0, width, height);
    const sourceData = workCtx.getImageData(0, 0, width, height);
    const d = sourceData.data;
    const total = width * height;

    const rCh = new Float32Array(total);
    const gCh = new Float32Array(total);
    const bCh = new Float32Array(total);
    const yCh = new Float32Array(total);
    const cbCh = new Float32Array(total);
    const crCh = new Float32Array(total);

    for (let i = 0; i < total; i++) {
      const idx = i * 4;
      const r = d[idx];
      const g = d[idx + 1];
      const b = d[idx + 2];
      rCh[i] = r;
      gCh[i] = g;
      bCh[i] = b;
      yCh[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      cbCh[i] = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
      crCh[i] = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    }

    const { face, ref } = analyzeFaceAndSkinTone(rCh, gCh, bCh, yCh, cbCh, crCh, width, height);
    const { mask, underEyeMask } = buildProtectedSkinMask(
      rCh,
      gCh,
      yCh,
      cbCh,
      crCh,
      width,
      height,
      face,
      ref,
    );

    const midR = Math.max(4, Math.round(width * 0.01));
    const wideR = Math.max(12, Math.round(width * 0.032));
    const macroR = Math.max(24, Math.round(width * 0.07));

    // Normalized masked denominators prevent wall/window/hair bleeding into skin estimates
    const denMid = boxBlurChannel(boxBlurChannel(mask, width, height, midR), width, height, midR);
    const denWide = boxBlurChannel(
      boxBlurChannel(mask, width, height, wideR),
      width,
      height,
      wideR,
    );
    const denMacro = boxBlurChannel(
      boxBlurChannel(mask, width, height, macroR),
      width,
      height,
      macroR,
    );

    const rSkinWide = maskedSmoothChannel(rCh, mask, denWide, width, height, wideR);
    const gSkinWide = maskedSmoothChannel(gCh, mask, denWide, width, height, wideR);
    const bSkinWide = maskedSmoothChannel(bCh, mask, denWide, width, height, wideR);
    const ySkinMid = maskedSmoothChannel(yCh, mask, denMid, width, height, midR);
    const ySkinWide = maskedSmoothChannel(yCh, mask, denWide, width, height, wideR);
    const ySkinMacro = maskedSmoothChannel(yCh, mask, denMacro, width, height, macroR);

    const weights = deriveConcernWeights(concerns);

    const week8 = renderSharpToneProjection(
      sourceData,
      rSkinWide,
      gSkinWide,
      bSkinWide,
      ySkinMid,
      ySkinWide,
      ySkinMacro,
      mask,
      underEyeMask,
      ref,
      weights,
      0.64,
    );

    const week12 = renderSharpToneProjection(
      sourceData,
      rSkinWide,
      gSkinWide,
      bSkinWide,
      ySkinMid,
      ySkinWide,
      ySkinMacro,
      mask,
      underEyeMask,
      ref,
      weights,
      0.95,
    );

    return {
      week8: week8 || imageSrc,
      week12: week12 || imageSrc,
      isProcessed: Boolean(week8 && week12),
    };
  } catch {
    return { week8: imageSrc, week12: imageSrc, isProcessed: false };
  }
}
