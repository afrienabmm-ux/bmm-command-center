"use server";

import { createWorker, type Worker } from "tesseract.js";
import path from "path";
import sharp from "sharp";

// Last-resort OCR engine (see runOcr below for the full Vision -> OCR.space
// -> Tesseract fallback chain) — free, self-hosted, no account or card
// needed, runs entirely inside this server process. The English language
// data is bundled into the deployment (see next.config.ts's
// outputFileTracingIncludes) and read straight off local disk via
// langPath, instead of being fetched from tesseract.js's default CDN on
// every cold start — that network fetch was slow enough to blow past the
// serverless function's time limit. (Passing the trained-data bytes
// directly via createWorker's Lang-object form looked cleaner but hits a
// bug in this version that corrupts the path used to open it — langPath
// is the well-trodden code path, so that's what's used here.)
//
// workerPath is also set explicitly, using process.cwd() rather than
// leaving tesseract.js to compute it from its own __dirname: Next's
// bundler rewrites __dirname inside compiled server code, so the
// library's default computation resolves to a bogus path (observed in
// production as "Cannot find module '/ROOT/node_modules/...'"). cwd()
// isn't affected by that rewriting, so pointing it at the real on-disk
// package files directly sidesteps the bug.
//
// Less accurate on messy handwriting than the cloud engines above, but
// works fine on printed/typed jobsheets and GenBlu screenshots as a last
// resort if both of those are ever unavailable.
let cachedWorker: Promise<Worker> | null = null;

function getWorker(): Promise<Worker> {
  if (!cachedWorker) {
    const langPath = path.join(process.cwd(), "lib/tesseract-data");
    const workerPath = path.join(process.cwd(), "node_modules/tesseract.js/src/worker-script/node/index.js");
    cachedWorker = createWorker("eng", 1, { langPath, workerPath, cachePath: "/tmp", gzip: false });
  }
  return cachedWorker;
}

// width is the word's on-page width — used to blank out printed label text
// when checking a signature box for ink.
export type PositionedWord = { text: string; x: number; yCenter: number; height: number; width: number };

function collectWordsFromTesseractBlocks(blocks: Tesseract.Block[] | null): PositionedWord[] {
  const words: PositionedWord[] = [];
  for (const block of blocks ?? []) {
    for (const paragraph of block.paragraphs ?? []) {
      for (const line of paragraph.lines ?? []) {
        for (const word of line.words ?? []) {
          const text = word.text?.trim();
          if (!text) continue;
          const { x0, y0, x1, y1 } = word.bbox;
          words.push({ text, x: x0, yCenter: (y0 + y1) / 2, height: y1 - y0 || 20, width: x1 - x0 });
        }
      }
    }
  }
  return words;
}

// Same reasoning regardless of which OCR engine produced the words: OCR
// groups text into lines/blocks by its own layout heuristics, which for a
// two-column "label ... value" form often separates a label from its
// value — rebuilding rows from each word's actual on-page position (top
// to bottom, left to right within a row) fixes that.
function reconstructRowsFromWords(words: PositionedWord[], fallbackText: string): string {
  if (words.length === 0) return fallbackText;

  const sorted = [...words].sort((a, b) => a.yCenter - b.yCenter);
  const rows: { yCenter: number; count: number; words: PositionedWord[] }[] = [];
  for (const word of sorted) {
    // Use the smaller of this word's height and the row's own word height as the
    // reference for tolerance, not just this word's height alone — a single
    // oversized/noisy bounding box (common on tightly-packed label rows like
    // "Page" / "User ID") would otherwise get an inflated merge radius and pull
    // in the next physical row's text.
    const row = rows.find((r) => Math.abs(r.yCenter - word.yCenter) < Math.min(word.height, r.words[0].height) * 0.6);
    if (row) {
      row.yCenter = (row.yCenter * row.count + word.yCenter) / (row.count + 1);
      row.count += 1;
      row.words.push(word);
    } else {
      rows.push({ yCenter: word.yCenter, count: 1, words: [word] });
    }
  }

  return rows
    .sort((a, b) => a.yCenter - b.yCenter)
    .map((r) =>
      r.words
        .sort((a, b) => a.x - b.x)
        .map((w) => w.text)
        .join(" ")
    )
    .join("\n");
}

// A phone photo of a paper form has uneven lighting, shadows, and JPEG
// noise that hurts OCR accuracy (either engine) much more than a clean
// screenshot — grayscale + contrast stretch + a touch of sharpening
// noticeably cuts down on misread characters (which otherwise break the
// label-matching regexes in jobsheet-actions.ts and silently leave a
// field blank rather than obviously wrong). Upscaling small images gives
// the OCR engine more pixels per character to work with. Output is
// normalized to JPEG so file size stays predictable regardless of the
// original photo's format (relevant for OCR.space's upload size limit).
export async function preprocessForOcr(buffer: Buffer): Promise<Buffer> {
  const image = sharp(buffer, { failOn: "none" }).rotate(); // auto-orients using the photo's EXIF tag
  const metadata = await image.metadata();
  const width = metadata.width ?? 0;
  const pipeline = width > 0 && width < 1600 ? image.resize({ width: 1600 }) : image;
  return pipeline.grayscale().normalize().sharpen().jpeg({ quality: 85 }).toBuffer();
}

// Was 500 KB at up to 1600 px — tightened 2026-10-15 when file storage
// neared the free plan's 1 GB. Tested on real jobsheets: 1200 px at
// quality ~60 averages ~100 KB and every printed line, handwritten note
// and signature is still clearly readable.
const DEFAULT_MAX_STORED_PHOTO_BYTES = 150 * 1024;
const MAX_STORED_PHOTO_WIDTH = 1200;

// Shrinks a jobsheet photo for long-term storage, entirely separate from
// preprocessForOcr above — the OCR pass always reads the original,
// untouched upload (see scan-jobsheet/route.ts), so how much this archived
// copy gets compressed can never affect scan accuracy. Kept in color and at
// a size still clearly readable by eye later, unlike the OCR copy which is
// grayscale and tuned for text recognition rather than looking right to a
// person.
//
// Quality is stepped down first — free (no visible change until fairly
// low), before shrinking the actual dimensions, which is more noticeable.
// Falls back to the smallest attempt if even that can't get under the
// target (an unusually busy/detailed photo) rather than looping forever.
export async function compressPhotoForStorage(buffer: Buffer, maxBytes: number = DEFAULT_MAX_STORED_PHOTO_BYTES): Promise<Buffer> {
  const oriented = await sharp(buffer, { failOn: "none" }).rotate().toBuffer();
  const metadata = await sharp(oriented).metadata();
  let width = Math.min(metadata.width ?? MAX_STORED_PHOTO_WIDTH, MAX_STORED_PHOTO_WIDTH);

  let best = oriented;
  for (const quality of [65, 60, 55, 50]) {
    best = await sharp(oriented).resize({ width, withoutEnlargement: true }).jpeg({ quality, mozjpeg: true }).toBuffer();
    if (best.length <= maxBytes) return best;
  }
  while (width > 800) {
    width = Math.round(width * 0.85);
    best = await sharp(oriented).resize({ width, withoutEnlargement: true }).jpeg({ quality: 55, mozjpeg: true }).toBuffer();
    if (best.length <= maxBytes) return best;
  }
  return best;
}

// Same idea for GenBlu app screenshots, which were stored exactly as
// uploaded (often a 1179×2556 PNG, sometimes a 4 MB JPEG). A phone
// screenshot is big, clean text on a flat background, so 900 px wide at
// quality 70 stays perfectly readable at ~60 KB — about 80% smaller.
// Only the stored copy is shrunk: the OCR/AI reading and the duplicate
// hash always use the original upload (see lib/genblu-actions.ts).
export async function compressScreenshotForStorage(buffer: Buffer): Promise<Buffer> {
  return sharp(buffer, { failOn: "none" })
    .rotate()
    .resize({ width: 900, withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 70, mozjpeg: true })
    .toBuffer();
}

type OcrSpaceWord = { WordText?: string; Left?: number; Top?: number; Width?: number; Height?: number };
type OcrSpaceResponse = {
  IsErroredOnProcessing?: boolean;
  ParsedResults?: {
    ParsedText?: string;
    TextOverlay?: { Lines?: { Words?: OcrSpaceWord[] }[] };
  }[];
};

type OcrResult = { text: string; words: PositionedWord[] };

type VisionVertex = { x?: number; y?: number };
type VisionTextAnnotation = { description?: string; boundingPoly?: { vertices?: VisionVertex[] } };
type VisionResponse = { responses?: { textAnnotations?: VisionTextAnnotation[]; error?: { message?: string } }[] };

// Primary OCR engine when GOOGLE_VISION_API_KEY is set — most accurate of
// the three on real phone photos of handwriting/messy jobsheets. Called
// via a plain API key over REST (no service-account JSON, which is fiddly
// to store as an env var on Vercel) — see GOOGLE_VISION_API_KEY in
// .env.example for how to get one. Returns null on any failure so the
// caller falls back to OCR.space/Tesseract instead of failing the scan.
async function extractViaGoogleVision(buffer: Buffer): Promise<OcrResult | null> {
  const apiKey = process.env.GOOGLE_VISION_API_KEY;
  if (!apiKey) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch(`https://vision.googleapis.com/v1/images:annotate?key=${apiKey}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        requests: [{ image: { content: buffer.toString("base64") }, features: [{ type: "TEXT_DETECTION" }] }],
      }),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as VisionResponse;
    const result = json.responses?.[0];
    if (!result || result.error) return null;

    // The first annotation is the whole recognized text blob (used only as
    // the fallback if word positions can't be reconstructed into rows);
    // every entry after that is one word with its own bounding box.
    const [full, ...wordAnnotations] = result.textAnnotations ?? [];
    const words: PositionedWord[] = [];
    for (const w of wordAnnotations) {
      const text = w.description?.trim();
      const vertices = w.boundingPoly?.vertices;
      if (!text || !vertices || vertices.length === 0) continue;
      const ys = vertices.map((v) => v.y ?? 0);
      const xs = vertices.map((v) => v.x ?? 0);
      const top = Math.min(...ys);
      const bottom = Math.max(...ys);
      words.push({ text, x: Math.min(...xs), yCenter: (top + bottom) / 2, height: bottom - top || 20, width: Math.max(...xs) - Math.min(...xs) });
    }
    return { text: reconstructRowsFromWords(words, full?.description ?? ""), words };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// Secondary engine, tried when Vision isn't configured or fails — a
// hosted API with a genuinely free tier (no card on file). Returns null
// (rather than throwing) for any reason it can't be used, so the caller
// falls back to Tesseract instead of failing the whole scan.
async function extractViaOcrSpace(buffer: Buffer): Promise<OcrResult | null> {
  const apiKey = process.env.OCR_SPACE_API_KEY;
  if (!apiKey) return null;

  const form = new FormData();
  form.append("apikey", apiKey);
  form.append("language", "eng");
  form.append("isOverlayRequired", "true");
  form.append("OCREngine", "2");
  form.append("scale", "true");
  form.append("detectOrientation", "true");
  form.append("file", new Blob([new Uint8Array(buffer)], { type: "image/jpeg" }), "scan.jpg");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch("https://api.ocr.space/parse/image", { method: "POST", body: form, signal: controller.signal });
    if (!res.ok) return null;
    const json = (await res.json()) as OcrSpaceResponse;
    if (json.IsErroredOnProcessing) return null;
    const result = json.ParsedResults?.[0];
    if (!result) return null;

    const words: PositionedWord[] = [];
    for (const line of result.TextOverlay?.Lines ?? []) {
      for (const word of line.Words ?? []) {
        const text = word.WordText?.trim();
        if (!text) continue;
        const top = word.Top ?? 0;
        const height = word.Height ?? 20;
        words.push({ text, x: word.Left ?? 0, yCenter: top + height / 2, height, width: word.Width ?? 0 });
      }
    }
    return { text: reconstructRowsFromWords(words, result.ParsedText ?? ""), words };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// Shared by extractTextFromImage and scanJobsheetImage — tries Google
// Vision first, then OCR.space, then falls back to the local Tesseract
// engine if both are unavailable or fail for any reason (missing/exhausted
// API key, network issue, etc.), and returns both the reconstructed text
// and each word's position (needed to locate the signature box on a
// jobsheet).
async function runOcr(buffer: Buffer): Promise<OcrResult> {
  const vision = await extractViaGoogleVision(buffer);
  if (vision !== null && vision.text.trim() !== "") {
    console.log("[runOcr] engine=google-vision");
    return vision;
  }

  const hosted = await extractViaOcrSpace(buffer);
  if (hosted !== null && hosted.text.trim() !== "") {
    console.log("[runOcr] engine=ocr.space");
    return hosted;
  }

  console.log("[runOcr] engine=tesseract");
  const worker = await getWorker();
  const { data } = await worker.recognize(buffer, {}, { blocks: true, text: true });
  const words = collectWordsFromTesseractBlocks(data.blocks);
  return { text: reconstructRowsFromWords(words, data.text ?? ""), words };
}

// Sends a photo (base64, no data: prefix) for OCR — see runOcr for engine
// selection.
export async function extractTextFromImage(base64Image: string): Promise<string> {
  const { text } = await extractTextAndWordsFromImage(base64Image);
  return text;
}

// Same OCR pass as extractTextFromImage, but also hands back each word's
// on-page position — needed when a screen's own layout (e.g. two
// side-by-side info cards) can jumble the linear reading order badly
// enough that text-only heuristics grab the wrong number, and only the
// real geometry (which number sits directly above which label) settles it.
export async function extractTextAndWordsFromImage(base64Image: string): Promise<{ text: string; words: PositionedWord[] }> {
  const rawBuffer = Buffer.from(base64Image, "base64");
  let buffer: Buffer;
  try {
    buffer = await preprocessForOcr(rawBuffer);
  } catch {
    // If preprocessing itself fails for some reason, fall back to the
    // original photo rather than blocking the scan entirely.
    buffer = rawBuffer;
  }
  return runOcr(buffer);
}

// A raw pixel-variance check (the previous approach) can't tell a pen
// stroke from a shadow — a hand/arm holding the phone casting a shadow
// across the signature box produces just as much variance as ink does.
// The fix: compare each region against a heavily blurred copy of itself.
// Blurring erases fine detail (pen strokes) but barely touches a shadow,
// since a shadow is already a smooth gradient over a much larger area —
// so the *difference* between the original and the blurred version
// isolates fine texture and mostly cancels out lighting/shadow.
const INK_RESIDUAL_THRESHOLD = 4;
const BLUR_SIGMA = 5;

function meanAbsDiff(a: Buffer, b: Buffer): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += Math.abs(a[i] - b[i]);
  return sum / n;
}

// Score for one region: how much fine (pen-stroke-scale) detail it has,
// with smooth lighting/shadow gradients subtracted out. Returns null if
// this particular region couldn't be cropped/read at all.
async function inkResidualScore(buffer: Buffer, left: number, top: number, width: number, height: number): Promise<number | null> {
  try {
    const region = sharp(buffer)
      .extract({ left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) })
      .greyscale();
    const [{ data: sharpBytes }, { data: blurredBytes }] = await Promise.all([
      region.clone().raw().toBuffer({ resolveWithObject: true }),
      region.clone().blur(BLUR_SIGMA).raw().toBuffer({ resolveWithObject: true }),
    ]);
    return meanAbsDiff(sharpBytes, blurredBytes);
  } catch {
    return null;
  }
}

export type SignatureCheck = { result: boolean | null; debug: string };

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j - 1], dp[j]);
      prev = tmp;
    }
  }
  return dp[n];
}

// Tolerates two different OCR failure modes on a label word: characters
// substituted/missing within it ("Custamer", "Signaturo" — caught by the
// edit-distance check), and it running together with an adjacent word
// with no space in between ("CustomerSignature" — caught by the substring
// check, since edit distance alone would see a whole extra word's worth
// of "difference" and reject it).
function looksLikeWord(raw: string, canonical: string): boolean {
  const normalized = raw.toLowerCase().replace(/[^a-z]/g, "");
  if (!normalized) return false;
  if (normalized.includes(canonical)) return true;
  const threshold = Math.max(1, Math.floor(canonical.length * 0.34));
  return levenshtein(normalized, canonical) <= threshold;
}

// The jobsheet has two signature lines — "Authorised Signature" (the
// branch/PIC's) and "Customer Signature" — both are checked, each found
// the same way: a prefix word ("customer" or "authorised") immediately
// to the left of "Signature", on the same line. Requiring the prefix
// word is how the two get told apart — anchoring on any word containing
// "signature" alone previously risked landing on the wrong one, since a
// real scan once came back "detected" on a completely blank customer box
// after doing exactly that. Matched loosely (looksLikeWord) so a
// slightly misread prefix doesn't make the whole check come back
// empty-handed.
function findSignatureLabel(words: PositionedWord[], prefix: string): PositionedWord | null {
  const prefixWords = words.filter((w) => looksLikeWord(w.text, prefix));
  let best: PositionedWord | null = null;
  let bestDist = Infinity;
  for (const p of prefixWords) {
    for (const w of words) {
      if (!looksLikeWord(w.text, "signature")) continue;
      if (w.x < p.x) continue;
      if (Math.abs(w.yCenter - p.yCenter) > p.height * 0.8) continue;
      const dist = w.x - p.x;
      if (dist < bestDist) {
        bestDist = dist;
        best = w;
      }
    }
  }
  return best;
}

// Best-effort check for a customer signature on a scanned jobsheet: finds
// a signature label's own position (found by findSignatureLabel above),
// then looks for actual pen-stroke texture near it — not just whether the
// printed label itself was read (that's always there, signed or not), and
// not fooled by a shadow across the page either. Checks a box both above
// and below the label, since where the blank signature line sits relative
// to the label varies by jobsheet template, and goes with whichever side
// scores higher. Returns a null result when neither region could be
// checked (different layout, bad crop, OCR miss) — the caller should ask
// a human to confirm by hand in that case rather than treating it as "not
// signed". Also returns the raw scores/threshold as a debug string — this
// heuristic has been miscalibrated before, so surfacing the actual
// numbers is how it gets fixed for real instead of guessed at again.
async function detectSignature(label: PositionedWord, buffer: Buffer, words: PositionedWord[], imageWidth: number, imageHeight: number): Promise<SignatureCheck> {
  // Wide enough to cover writing that drifts either side of where the
  // label starts, clamped to the image so a label near an edge doesn't
  // overflow.
  const boxWidth = Math.min(imageWidth, label.height * 14);
  const left = Math.max(0, Math.min(label.x - boxWidth * 0.3, imageWidth - boxWidth));
  if (boxWidth < 10) return { result: null, debug: "label found but box too narrow to check" };

  // How tall the signature box actually is varies by jobsheet template —
  // some have a short blank line right against the label, others (like a
  // real one that came back "not detected" in production) leave several
  // times that much room for a full cursive signature. A fixed multiplier
  // can't fit both: too short misses a real signature on the tall-box
  // template, too tall (previously 4x, uncapped) reaches into printed
  // content some templates place close on either side — a defect-checklist
  // grid above the customer box on some templates, and on the Authorised
  // Signature box specifically, the printed "This Is Computer Generated
  // Document / No Signature Is Required" disclaimer sitting just below
  // it — and misreads its borders/text as ink on a blank line.
  //
  // Fix: let both the "above" and "below" regions grow generously (up to
  // 4x label height), but clamp each at whichever OCR word sits closest
  // on that side, in roughly the same horizontal band — that's the actual
  // printed content the box needs to stop before, on whichever template
  // has one. No such word on a side (plenty of templates don't) just
  // means the full generous height is used there.
  const maxSideHeight = label.height * 4;
  const sideMargin = label.height * 0.3;
  const minSideHeight = 20;

  function nearestWord(direction: "above" | "below"): PositionedWord | null {
    return words.reduce<PositionedWord | null>((nearest, w) => {
      if (w === label) return nearest;
      if (w.x < left - label.height || w.x > left + boxWidth) return nearest;
      if (direction === "above") {
        const boundary = label.yCenter - label.height / 2;
        const wordBottom = w.yCenter + w.height / 2;
        if (wordBottom >= boundary) return nearest;
        if (!nearest || wordBottom > nearest.yCenter + nearest.height / 2) return w;
      } else {
        const boundary = label.yCenter + label.height / 2;
        const wordTop = w.yCenter - w.height / 2;
        if (wordTop <= boundary) return nearest;
        if (!nearest || wordTop < nearest.yCenter - nearest.height / 2) return w;
      }
      return nearest;
    }, null);
  }

  const aboveBottom = label.yCenter - label.height / 2;
  const nearestAbove = nearestWord("above");
  const aboveHeight = nearestAbove
    ? Math.min(maxSideHeight, aboveBottom - (nearestAbove.yCenter + nearestAbove.height / 2) - sideMargin)
    : maxSideHeight;

  const belowTop = label.yCenter + label.height / 2;
  const nearestBelow = nearestWord("below");
  const belowHeight = nearestBelow
    ? Math.min(maxSideHeight, nearestBelow.yCenter - nearestBelow.height / 2 - belowTop - sideMargin)
    : Math.max(label.height * 1.5, minSideHeight);

  const candidates: { name: string; top: number; height: number }[] = [
    { name: "above", top: aboveBottom - Math.max(aboveHeight, minSideHeight), height: Math.max(aboveHeight, minSideHeight) },
    { name: "below", top: belowTop, height: Math.max(belowHeight, minSideHeight) },
  ];

  // The "above" and "below" candidates don't depend on each other — scoring
  // them one at a time (the previous version) made this step pay for both
  // crops' latency back to back for no reason.
  const scored = await Promise.all(
    candidates.map(async (region) => {
      const top = Math.max(0, Math.min(region.top, imageHeight - 1));
      const height = Math.min(region.height, imageHeight - top);
      if (height < 10) return { name: region.name, score: null as number | null, reason: "offscreen" };
      const score = await inkResidualScore(buffer, left, top, boxWidth, height);
      return { name: region.name, score, reason: score === null ? "crop failed" : null };
    })
  );

  let maxScore = 0;
  let checkedAny = false;
  const scoreLog: string[] = [];
  for (const { name, score, reason } of scored) {
    if (score === null) {
      scoreLog.push(`${name}=skipped(${reason})`);
      continue;
    }
    scoreLog.push(`${name}=${score.toFixed(2)}`);
    maxScore = Math.max(maxScore, score);
    checkedAny = true;
  }
  const debug = `label@(${Math.round(label.x)},${Math.round(label.yCenter)}) box=${Math.round(boxWidth)}w above=${Math.round(candidates[0].height)}h below=${Math.round(candidates[1].height)}h scores: ${scoreLog.join(", ")} threshold=${INK_RESIDUAL_THRESHOLD}`;
  if (!checkedAny) return { result: null, debug };
  return { result: maxScore > INK_RESIDUAL_THRESHOLD, debug };
}

// The signature box itself: from the label down to the "DATE :" line under
// it, reaching right of the label too (plenty of customers sign beside the
// label rather than under it). Nothing above the label — on these jobsheets
// that's the printed defect table, whose lines read as "ink" and used to make
// every blank box pass.
export type SignatureBox = { left: number; top: number; width: number; height: number; mask: { left: number; top: number; right: number; bottom: number }; unit: number };

function findSignatureBox(words: PositionedWord[], prefix: string, imageWidth: number, imageHeight: number, label?: PositionedWord): SignatureBox | null {
  const sig = label ?? findSignatureLabel(words, prefix);
  if (!sig) return null;
  const pre = words
    .filter((w) => looksLikeWord(w.text, prefix) && w.x <= sig.x && Math.abs(w.yCenter - sig.yCenter) <= sig.height * 0.8)
    .sort((a, b) => b.x - a.x)[0];
  const h = Math.max(8, sig.height);
  const labelLeft = pre ? pre.x : sig.x - (sig.width || h * 5);
  const labelRight = sig.x + (sig.width || h * 5);
  const labelTop = sig.yCenter - h / 2;
  const labelBottom = sig.yCenter + h / 2;

  const date = words
    .filter((w) => looksLikeWord(w.text, "date") && w.yCenter > labelBottom + h * 0.5 && w.yCenter < labelBottom + h * 9 && w.x > labelLeft - h * 6 && w.x < labelRight + h * 2)
    .sort((a, b) => a.yCenter - b.yCenter)[0];
  const bottom = date ? date.yCenter - date.height / 2 - h * 0.45 : labelBottom + h * 5;

  const left = Math.max(0, Math.round(labelLeft - h * 2));
  const top = Math.max(0, Math.round(labelTop - h * 0.3));
  const right = Math.min(imageWidth, Math.round(labelRight + h * 6));
  const boxBottom = Math.min(imageHeight, Math.round(bottom));
  if (right - left < h * 3 || boxBottom - top < h * 1.5) return null;
  return {
    left,
    top,
    width: right - left,
    height: boxBottom - top,
    // The printed "Customer Signature" words themselves — never counted as ink.
    mask: { left: labelLeft - h * 0.25, top: labelTop - h * 0.25, right: labelRight + h * 0.25, bottom: labelBottom + h * 0.25 },
    unit: h,
  };
}

// Pen ink = pixels clearly darker than the paper right around them. A shadow
// darkens a whole area evenly, so against its own blurred surroundings it
// barely registers; a median filter first drops isolated scanner specks. The
// score is ink area relative to the label's text height, so photo size and
// distance don't change it.
// Tuned against 944 hand-checked jobsheets (Sept 2026): catches 11 of the 13
// known blank boxes and wrongly flags 1 of 931 signed ones.
const SIGNATURE_INK_DELTA = 55;
const SIGNATURE_INK_THRESHOLD = 0.3;

async function signatureInkScore(buffer: Buffer, box: SignatureBox, delta = SIGNATURE_INK_DELTA): Promise<number> {
  const region = sharp(buffer).extract({ left: box.left, top: box.top, width: box.width, height: box.height }).greyscale().median(3);
  const [{ data: px }, { data: bg }] = await Promise.all([
    region.clone().raw().toBuffer({ resolveWithObject: true }),
    region.clone().blur(Math.max(4, box.unit * 0.8)).raw().toBuffer({ resolveWithObject: true }),
  ]);
  const inMask = (x: number, y: number) => {
    const ax = box.left + x, ay = box.top + y;
    return ax >= box.mask.left && ax <= box.mask.right && ay >= box.mask.top && ay <= box.mask.bottom;
  };
  // Grey, dim photos shrink every contrast, real pen strokes included — so
  // the bar scales with how bright the paper actually is in this photo.
  const paperVals: number[] = [];
  for (let y = 0; y < box.height; y++) for (let x = 0; x < box.width; x++) if (!inMask(x, y)) paperVals.push(px[y * box.width + x]);
  paperVals.sort((a, b) => a - b);
  const paper = paperVals[Math.floor(paperVals.length * 0.9)] ?? 255;
  const bar = (delta * paper) / 255;
  let ink = 0;
  for (let y = 0; y < box.height; y++) {
    for (let x = 0; x < box.width; x++) {
      if (inMask(x, y)) continue;
      const i = y * box.width + x;
      if (bg[i] - px[i] > bar) ink++;
    }
  }
  return ink / (box.unit * box.unit);
}

// When the customer signs right across the printed "Customer Signature"
// words, OCR can't read the pair any more (Dec 2026: JBA010143 was signed but
// blocked). Look for what's left of it in the bottom-right of the page: the
// word "Customer" alone (the label is placed just right of it), or a lone
// "Signature" on the right half at roughly the height of "Authorised
// Signature" on the left.
function findCustomerLabelLoose(words: PositionedWord[], imageWidth: number, imageHeight: number): PositionedWord | null {
  const inCorner = (w: PositionedWord) => w.yCenter > imageHeight * 0.6 && w.x > imageWidth * 0.4;
  const customer = words
    .filter((w) => inCorner(w) && looksLikeWord(w.text, "customer"))
    .sort((a, b) => b.yCenter - a.yCenter)[0];
  if (customer) {
    const h = Math.max(8, customer.height);
    const width = customer.width || h * 5;
    return { text: "Signature", x: customer.x + width + h * 0.3, yCenter: customer.yCenter, height: customer.height, width: width * 1.1 };
  }
  const authorised = findSignatureLabel(words, "authorised");
  const lone = words.filter((w) => {
    if (!inCorner(w) || w.x < imageWidth * 0.5 || !looksLikeWord(w.text, "signature")) return false;
    if (!authorised) return true;
    return Math.abs(w.yCenter - authorised.yCenter) <= authorised.height * 3;
  });
  return lone.sort((a, b) => a.yCenter - b.yCenter)[0] ?? null;
}

// Runs detectSignature for one named prefix ("customer" or "authorised"),
// handling the "label not found at all" case that only applies once per
// signature (detectSignature itself just checks pixels near a label it's
// already been handed).
async function detectSignatureFor(
  prefix: string,
  buffer: Buffer,
  words: PositionedWord[],
  imageWidth: number,
  imageHeight: number
): Promise<SignatureCheck> {
  let label = findSignatureLabel(words, prefix);
  let loose = false;
  if (!label && prefix === "customer") {
    label = findCustomerLabelLoose(words, imageWidth, imageHeight);
    loose = label !== null;
  }
  if (!label) return { result: null, debug: `no '${prefix} signature' label found by OCR` };
  // Customer box: the box-under-the-label check. Falls back to the older
  // above/below check only when the box can't be placed on this layout.
  if (prefix === "customer") {
    const box = findSignatureBox(words, prefix, imageWidth, imageHeight, label);
    if (box) {
      try {
        const score = await signatureInkScore(buffer, box);
        return {
          result: score > SIGNATURE_INK_THRESHOLD,
          debug: `${loose ? "loose label; " : ""}box ${box.width}x${box.height}@(${box.left},${box.top}) ink=${score.toFixed(2)} threshold=${SIGNATURE_INK_THRESHOLD}`,
        };
      } catch {
        // crop failed — fall through to the older check
      }
    }
  }
  return detectSignature(label, buffer, words, imageWidth, imageHeight);
}

export type JobsheetScanResult = {
  text: string;
  signatureDetected: boolean | null;
  signatureDebug: string;
  // The "Authorised Signature" line — the branch/PIC's, not the
  // customer's. Same best-effort ink check, kept as its own result since
  // either line can be missing independently of the other.
  picSignatureDetected: boolean | null;
  picSignatureDebug: string;
  // A clean digital job card from the system — no signature needed.
  computerCopy: boolean;
};

// Same OCR pipeline as extractTextFromImage, plus a best-effort check of
// both signature lines — kept separate so GenBlu screenshot scanning
// (which has no signature box) doesn't pay for the extra image work.
// A job card exported straight from the system (a clean digital page, not a
// photo or scan of the paper) can never carry a signature — it says "No
// Signature Is Required". Such a page is mostly pure white with pure white
// corners; a phone photo of paper always has shadows and grey paper. Scanned
// PDFs are left out on purpose: they look just as clean but are real paper
// copies (Nov 2026, checked against 93 hand-sorted jobsheets).
export async function looksLikeComputerCopy(buffer: Buffer): Promise<boolean> {
  try {
    const { data, info } = await sharp(buffer).greyscale().resize(200).raw().toBuffer({ resolveWithObject: true });
    const { width: w, height: h } = info;
    let white = 0;
    for (const v of data) if (v >= 235) white++;
    const cw = Math.max(2, Math.floor(w / 20));
    const ch = Math.max(2, Math.floor(h / 20));
    const cornerMean = (x0: number, y0: number) => {
      let sum = 0;
      for (let y = y0; y < y0 + ch; y++) for (let x = x0; x < x0 + cw; x++) sum += data[y * w + x];
      return sum / (cw * ch);
    };
    const corners = [cornerMean(0, 0), cornerMean(w - cw, 0), cornerMean(0, h - ch), cornerMean(w - cw, h - ch)];
    return white / data.length >= 0.7 && Math.min(...corners) >= 230;
  } catch {
    return false;
  }
}

export async function scanJobsheetImage(base64Image: string, opts: { fromPdf?: boolean } = {}): Promise<JobsheetScanResult> {
  const rawBuffer = Buffer.from(base64Image, "base64");
  const computerCopy = opts.fromPdf ? false : await looksLikeComputerCopy(rawBuffer);
  let buffer: Buffer;
  try {
    buffer = await preprocessForOcr(rawBuffer);
  } catch {
    buffer = rawBuffer;
  }
  const [{ text, words }, metadata] = await Promise.all([runOcr(buffer), sharp(buffer).metadata()]);
  const [customerCheck, picCheck]: [SignatureCheck, SignatureCheck] =
    metadata.width && metadata.height
      ? await Promise.all([
          detectSignatureFor("customer", buffer, words, metadata.width, metadata.height),
          detectSignatureFor("authorised", buffer, words, metadata.width, metadata.height),
        ])
      : [
          { result: null, debug: "image had no readable dimensions" },
          { result: null, debug: "image had no readable dimensions" },
        ];
  return {
    text,
    signatureDetected: customerCheck.result,
    signatureDebug: customerCheck.debug,
    picSignatureDetected: picCheck.result,
    picSignatureDebug: picCheck.debug,
    computerCopy,
  };
}

// Renders a scanned PDF's first page to a real image, so it can go
// through the exact same pipeline a phone photo does (scanJobsheetImage
// below) — the same OCR, the same row-reconstruction already tuned
// against many real jobsheets, and critically, a real ink-residual
// signature check instead of a text-based guess. A PDF has no pixels of
// its own to inspect (that's the whole reason the previous approach had
// to ask Vision to read the PDF's text directly and could only ever
// confirm a signature that happened to read as legible text) — rendering
// it once up front turns "scanned PDF" into "just another photo" for
// every step after this one.
//
// pdfjs-dist's own worker/wasm loading (built for a browser) doesn't
// apply here — imported directly and driven synchronously in this same
// process instead. Its JBIG2/JPEG2000 decoders load their .wasm files
// from `wasmUrl` at runtime, which Next's automatic bundler can't see (no
// static import to trace) — see PDFJS_TRACE_INCLUDES in next.config.ts,
// which force-includes those files in the deployed function the same way
// tesseract.js's language data already needed to be.
export async function rasterizePdfFirstPage(base64Pdf: string): Promise<Buffer> {
  const [pdfjsLib, canvasLib, path] = await Promise.all([
    import("pdfjs-dist/legacy/build/pdf.mjs"),
    import("@napi-rs/canvas"),
    import("path"),
  ]);
  // A plain filesystem path, not a file:// URL — pdfjs's own Node data
  // factory (used automatically when it detects it's running under Node)
  // reads this straight via `fs.readFile(url)`, which needs an ordinary
  // path string. A file:// string looks equally plausible (browsers want
  // exactly that), but fs.readFile doesn't parse the scheme out of a
  // string — it treats the whole thing as one literal filename — so a
  // wasmUrl built as a URL silently fails to resolve to any real file at
  // read time (this is also why it depends on the OS: on Windows the
  // bogus path can still stumble onto content that half-renders; on
  // Vercel's Linux runtime it fails outright and the JBIG2-encoded scan
  // image never decodes, leaving the whole page blank).
  const wasmUrl = path.join(process.cwd(), "node_modules/pdfjs-dist/wasm") + "/";

  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(Buffer.from(base64Pdf, "base64")), wasmUrl }).promise;
  const page = await doc.getPage(1);
  // Matches the width preprocessForOcr upscales a small photo to — plenty
  // of resolution for OCR and for the ink-residual check's own crops
  // without ballooning render time.
  const nativeViewport = page.getViewport({ scale: 1 });
  const scale = 1600 / nativeViewport.width;
  const viewport = page.getViewport({ scale });
  const canvas = canvasLib.createCanvas(viewport.width, viewport.height);
  const ctx = canvas.getContext("2d");
  await page.render({
    canvas: canvas as unknown as HTMLCanvasElement,
    canvasContext: ctx as unknown as CanvasRenderingContext2D,
    viewport,
  }).promise;
  return canvas.toBuffer("image/png");
}

export async function scanJobsheetPdf(base64Pdf: string): Promise<JobsheetScanResult> {
  let imageBuffer: Buffer;
  try {
    imageBuffer = await rasterizePdfFirstPage(base64Pdf);
  } catch {
    throw new Error("Couldn't read that PDF — please upload a photo (JPG or PNG) instead.");
  }
  return scanJobsheetImage(imageBuffer.toString("base64"), { fromPdf: true });
}
