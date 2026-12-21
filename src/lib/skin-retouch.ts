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
  texture: number;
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
    darkCircles: has(["dark circle", "under", "eye", "puff", "tired", "hollow"]) ? 1.0 : 0.82,
    redness: has(["acne", "blemish", "red", "pie", "rosacea", "inflam", "sensit", "bump"])
      ? 1.0
      : 0.7,
    texture: has(["texture", "pore", "line", "wrinkle", "rough", "scar", "flak", "dry"])
      ? 1.0
      : 0.75,
  };
}

/**
 * Exact O(N) separable sliding-window box blur on a single-channel Float32Array.
 * Window at index x covers [max(0, x - r) .. min(len - 1, x + r)].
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

  // Horizontal pass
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

  // Vertical pass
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

function gaussianApproxChannel(
  src: Float32Array,
  width: number,
  height: number,
  radius: number,
): Float32Array {
  const pass1 = boxBlurChannel(src, width, height, radius);
  return boxBlurChannel(pass1, width, height, radius);
}

/**
 * Locate the facial skin region dynamically (handles selfies held higher/lower in frame)
 * and sample the user's true baseline facial skin tone.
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
  // Coarse scan across central 70% of image to locate largest skin-tone cluster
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
        // Favor upper-center portrait skin slightly over lower neck/shirt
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
    const estX = weightedX / totalWeight;
    const estY = weightedY / totalWeight;
    // Clamp smoothly to realistic portrait bounds
    cx = Math.max(width * 0.32, Math.min(width * 0.68, estX));
    cy = Math.max(height * 0.32, Math.min(height * 0.64, estY));
  }

  // Compute adaptive skin spread around (cx, cy)
  const rx = width * 0.33;
  const ry = height * 0.32;

  // Sample core cheek/nose skin around detected center
  const sampleRx = width * 0.16;
  const sampleRy = height * 0.15;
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

  // Detect eye row dynamically inside upper portion of face oval by finding symmetrical dark horizontal contrast
  const eyeSearchTop = Math.max(4, Math.floor(cy - ry * 0.42));
  const eyeSearchBottom = Math.min(height - 4, Math.floor(cy + ry * 0.05));
  let bestEyeRow = Math.round(cy - ry * 0.16);
  let bestRowScore = -1;

  for (let y = eyeSearchTop; y < eyeSearchBottom; y += 2) {
    let darkContrastScore = 0;
    const lx1 = Math.max(2, Math.floor(cx - rx * 0.56));
    const lx2 = Math.max(lx1 + 2, Math.floor(cx - rx * 0.16));
    const rx1 = Math.min(width - 4, Math.floor(cx + rx * 0.16));
    const rx2 = Math.min(width - 2, Math.floor(cx + rx * 0.56));

    let lDark = 0;
    let rDark = 0;
    for (let x = lx1; x < lx2; x += 2) {
      const i = y * width + x;
      if (yCh[i] < ref.refY * 0.72) {
        lDark += ref.refY - yCh[i];
      }
    }
    for (let x = rx1; x < rx2; x += 2) {
      const i = y * width + x;
      if (yCh[i] < ref.refY * 0.72) {
        rDark += ref.refY - yCh[i];
      }
    }
    // Reward bilateral symmetry of both eyes
    darkContrastScore = Math.min(lDark, rDark) * 2 + (lDark + rDark) * 0.25;
    if (darkContrastScore > bestRowScore) {
      bestRowScore = darkContrastScore;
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
    underEyeY: bestEyeRow + ry * 0.135,
    eyeRx: rx * 0.25,
    eyeRy: ry * 0.145,
  };

  return { face, ref };
}

/**
 * Build soft [0..1] protection masks covering facial skin ONLY while excluding:
 * - Background walls, car windows, clothes
 * - Hair, mustache, beard, eyebrows, eyelashes, pupils, and lips
 * - High-contrast edges (eye contours, glasses, hair strands)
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

      // 1. Spatial face oval gate (excludes walls, windows, and lower torso/shirt)
      const dxF = (x - face.cx) / face.rx;
      const dyF = (y - face.cy) / face.ry;
      const dFace = Math.sqrt(dxF * dxF + dyF * dyF);
      if (dFace >= 1.12) continue;
      const spatialWeight = 1 - smoothstep(0.72, 1.12, dFace);

      // 2. Chromaticity skin match relative to this user's sampled facial skin
      const cb = cbCh[i];
      const cr = crCh[i];
      const lum = yCh[i];

      if (cb < 72 || cb > 135 || cr < 129 || cr > 182) continue;

      const dChroma = Math.hypot(cb - ref.refCb, cr - ref.refCr);
      const chromaWeight = 1 - smoothstep(ref.valid ? 15 : 22, ref.valid ? 32 : 40, dChroma);
      if (chromaWeight <= 0.01) continue;

      // 3. Protect dark hair, mustache, beard, eyebrows, pupils, and nostrils
      const darkThreshold = Math.max(28, ref.refY * 0.45);
      const lumWeight = smoothstep(darkThreshold * 0.72, darkThreshold * 1.16, lum);

      // Protect lips (lower central face region with distinctly higher red saturation)
      const inLipBox =
        x > face.cx - face.rx * 0.34 &&
        x < face.cx + face.rx * 0.34 &&
        y > face.cy + face.ry * 0.22 &&
        y < face.cy + face.ry * 0.62;
      let lipProtect = 1;
      if (inLipBox) {
        const rednessRatio = (rCh[i] - gCh[i]) / Math.max(20, lum);
        lipProtect = 1 - smoothstep(0.23, 0.4, rednessRatio);
      }

      // 4. Local edge / hair-strand protection (keeps eyelashes, beard, eyes crisp)
      const gx = Math.abs(yCh[i + 1] - yCh[i - 1]);
      const gy = Math.abs(yCh[i + width] - yCh[i - width]);
      const edgeMag = gx + gy;
      const edgeProtect = 1 - smoothstep(26, 64, edgeMag);

      const weight = spatialWeight * chromaWeight * lumWeight * lipProtect * edgeProtect;
      rawMask[i] = weight;

      // Check bilateral under-eye infraorbital region for dark circle correction
      const dLeft = Math.hypot((x - face.leftEyeX) / face.eyeRx, (y - face.underEyeY) / face.eyeRy);
      const dRight = Math.hypot(
        (x - face.rightEyeX) / face.eyeRx,
        (y - face.underEyeY) / face.eyeRy,
      );
      const dEye = Math.min(dLeft, dRight);
      if (dEye < 1.2) {
        const eyeSpatial = 1 - smoothstep(0.4, 1.2, dEye);
        rawUnderEye[i] = eyeSpatial * spatialWeight * lumWeight * edgeProtect;
      }
    }
  }

  return {
    mask: boxBlurChannel(rawMask, width, height, 3),
    underEyeMask: boxBlurChannel(rawUnderEye, width, height, 4),
  };
}

/**
 * Render one clinical projection stage cleanly onto an offscreen canvas.
 */
function renderClinicalProjection(
  sourceData: ImageData,
  rWide: Float32Array,
  gWide: Float32Array,
  bWide: Float32Array,
  yWide: Float32Array,
  rFine: Float32Array,
  gFine: Float32Array,
  bFine: Float32Array,
  rMacro: Float32Array,
  gMacro: Float32Array,
  bMacro: Float32Array,
  yMacro: Float32Array,
  skinMask: Float32Array,
  underEyeMask: Float32Array,
  ref: { refR: number; refG: number; refB: number },
  weights: ConcernWeights,
  stageFactor: number, // ~0.62 for 8 weeks, ~0.92 for 12 weeks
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

  const spotLiftStrength = clamp01(0.62 * stageFactor * weights.pigmentation);
  const macroSpotStrength = clamp01(0.38 * stageFactor * weights.pigmentation);
  const underEyeStrength = clamp01(0.72 * stageFactor * weights.darkCircles);
  const rednessStrength = clamp01(0.64 * stageFactor * weights.redness);
  const smoothStrength = clamp01(0.55 * stageFactor * weights.texture);
  const detailKeep = 1 - smoothStrength * 0.4; // Retain ~60-78% of real micro skin pores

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

    // 1. Frequency Separation Base: smooth patchy tone while keeping pores natural
    const baseR = rFine[i] + (rWide[i] - rFine[i]) * smoothStrength;
    const baseG = gFine[i] + (gWide[i] - gFine[i]) * smoothStrength;
    const baseB = bFine[i] + (bWide[i] - bFine[i]) * smoothStrength;

    let detR = origR - rFine[i];
    let detG = origG - gFine[i];
    let detB = origB - bFine[i];
    const detY = 0.299 * detR + 0.587 * detG + 0.114 * detB;
    if (detY < -3.5) {
      const pitDamp = 1 - smoothStrength * 0.4;
      detR *= pitDamp;
      detG *= pitDamp;
      detB *= pitDamp;
    }

    let r = baseR + detR * detailKeep;
    let g = baseG + detG * detailKeep;
    let b = baseB + detB * detailKeep;

    // 2. Selective Dark-Spot & Hyperpigmentation Shadow Lifting
    // Lifts ONLY darker spots toward local surrounding healthy skin (no white washout!)
    const localDeficit = yWide[i] - origY;
    if (localDeficit > 2) {
      const liftRatio = clamp01(localDeficit / 42) * spotLiftStrength;
      r = r + (rWide[i] - r) * liftRatio;
      g = g + (gWide[i] - g) * liftRatio;
      b = b + (bWide[i] - b) * liftRatio;
    }

    // Broad uneven tan / melasma patch evening toward macro skin luminance
    const macroDeficit = yMacro[i] - origY;
    if (macroDeficit > 5) {
      const macroLift = clamp01(macroDeficit / 54) * macroSpotStrength;
      r = r + (rMacro[i] - r) * macroLift;
      g = g + (gMacro[i] - g) * macroLift;
      b = b + (bMacro[i] - b) * macroLift;
    }

    // 3. Targeted Under-Eye Dark Circle Correction
    const eyeW = underEyeMask[i];
    if (eyeW > 0.02) {
      const targetR = Math.max(rMacro[i], ref.refR * 0.96);
      const targetG = Math.max(gMacro[i], ref.refG * 0.96);
      const targetB = Math.max(bMacro[i], ref.refB * 0.96);
      const curY = 0.299 * r + 0.587 * g + 0.114 * b;
      const targetY = 0.299 * targetR + 0.587 * targetG + 0.114 * targetB;

      if (targetY > curY + 2) {
        const darkSeverity = clamp01((targetY - curY) / 38);
        const blendEye = eyeW * underEyeStrength * (0.45 + 0.55 * darkSeverity);
        r = r + (targetR - r) * blendEye;
        g = g + (targetG - g) * blendEye;
        b = b + (targetB - b) * blendEye;
      }
    }

    // 4. Acne & Post-Inflammatory Redness Neutralization
    const refRedMargin = ref.refR - 0.5 * (ref.refG + ref.refB);
    const curRedMargin = r - 0.5 * (g + b);
    const wideRedMargin = rWide[i] - 0.5 * (gWide[i] + bWide[i]);
    const redExcess = curRedMargin - Math.max(refRedMargin + 3, wideRedMargin + 2);
    if (redExcess > 2.5) {
      const calm = clamp01(redExcess / 24) * rednessStrength;
      r -= redExcess * calm * 0.68;
      g += redExcess * calm * 0.22;
      b += redExcess * calm * 0.12;
    }

    // 5. Subtle barrier clarity ONLY inside protected skin mask (highlights stay safe)
    const glowBoost = 1 + 0.025 * stageFactor * (1 - smoothstep(180, 235, origY));
    r *= glowBoost;
    g *= glowBoost;
    b *= glowBoost;

    out[idx] = clampByte(Math.round(origR + (r - origR) * m));
    out[idx + 1] = clampByte(Math.round(origG + (g - origG) * m));
    out[idx + 2] = clampByte(Math.round(origB + (b - origB) * m));
    out[idx + 3] = alpha;
  }

  ctx.putImageData(outImg, 0, 0);
  return outCanvas.toDataURL("image/jpeg", 0.92);
}

/**
 * Generate Week 8 and Week 12 target preview images purely client-side on HTML5 Canvas.
 * Preserves background, clothes, eyes, hair, and mustache while specifically lifting
 * dark circles, pigmentation, uneven tone, and acne redness.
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

    const maxDim = 540;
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

    const fineR = Math.max(2, Math.round(width * 0.007));
    const wideR = Math.max(10, Math.round(width * 0.036));
    const macroR = Math.max(20, Math.round(width * 0.075));

    const rFine = gaussianApproxChannel(rCh, width, height, fineR);
    const gFine = gaussianApproxChannel(gCh, width, height, fineR);
    const bFine = gaussianApproxChannel(bCh, width, height, fineR);

    const rWide = gaussianApproxChannel(rCh, width, height, wideR);
    const gWide = gaussianApproxChannel(gCh, width, height, wideR);
    const bWide = gaussianApproxChannel(bCh, width, height, wideR);
    const yWide = gaussianApproxChannel(yCh, width, height, wideR);

    const rMacro = gaussianApproxChannel(rCh, width, height, macroR);
    const gMacro = gaussianApproxChannel(gCh, width, height, macroR);
    const bMacro = gaussianApproxChannel(bCh, width, height, macroR);
    const yMacro = gaussianApproxChannel(yCh, width, height, macroR);

    const weights = deriveConcernWeights(concerns);

    const week8 = renderClinicalProjection(
      sourceData,
      rWide,
      gWide,
      bWide,
      yWide,
      rFine,
      gFine,
      bFine,
      rMacro,
      gMacro,
      bMacro,
      yMacro,
      mask,
      underEyeMask,
      ref,
      weights,
      0.62,
    );

    const week12 = renderClinicalProjection(
      sourceData,
      rWide,
      gWide,
      bWide,
      yWide,
      rFine,
      gFine,
      bFine,
      rMacro,
      gMacro,
      bMacro,
      yMacro,
      mask,
      underEyeMask,
      ref,
      weights,
      0.92,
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
