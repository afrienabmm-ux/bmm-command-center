"use server";

import { createHash } from "crypto";
import { revalidatePath } from "next/cache";
import { supabaseAdmin } from "./supabase-server";
import { requireApproved, assertCanEditBranch } from "./current-user";
import type { GenbluRegistration, GenbluTransaction } from "./types";
import { BRANCHES, type Branch } from "./branch";
import { extractTextFromImage, extractTextAndWordsFromImage, compressScreenshotForStorage, type PositionedWord } from "./vision";
import { extractGenbluEventWithAi } from "./ai-genblu-extract";
import { logActivity } from "./activity-log";
import { normalizeName, namesLikelyMatch, expandNameConnectors } from "./name-matching";
import { isSameAward } from "./genblu-same-award";
import { fetchAllRows } from "./fetch-all";
import { isNewBikeAward } from "./genblu-rules";
import { buildGenbluReview, type GenbluReview } from "./genblu-review";

const BUCKET = "genblu-screenshots";

type Row = {
  id: string;
  branch: Branch;
  salesperson_name: string;
  salesperson_code: string;
  customer_name: string;
  customer_plate_no: string;
  screenshot_path: string | null;
  points_accrued: number | null;
  source: "new_customer" | "has_jobsheet";
  name_mismatch_remark: string | null;
  created_at: string;
  external_source_id: string | null;
};

function toReg(r: Row): GenbluRegistration {
  return {
    id: r.id,
    branch: r.branch,
    salespersonName: r.salesperson_name,
    salespersonCode: r.salesperson_code,
    customerName: r.customer_name,
    customerPlateNo: r.customer_plate_no,
    screenshotPath: r.screenshot_path,
    pointsAccrued: r.points_accrued,
    source: r.source,
    nameMismatchRemark: r.name_mismatch_remark,
    createdAt: r.created_at,
    externalSourceId: r.external_source_id,
  };
}

// Looked up fresh by name each time (rather than stored as a link) so
type MatchedRegistration = { id: string; points_accrued: number | null; source: string; created_at: string };

// Point Allocation and GenBlu Register stay two independent tables — this
// only ever updates an existing Tracker entry, never creates one, so a
// points event for someone not yet registered just logs normally with no
// side effect on the Tracker.
// Membership numbers like "258-1182-544", compared digits only.
function sameMember(a: string | null | undefined, b: string | null | undefined): boolean | null {
  const x = (a ?? "").replace(/\D/g, "");
  const y = (b ?? "").replace(/\D/g, "");
  if (!x || !y) return null; // one side unknown: can't tell
  if (x.length !== y.length) return false;
  // One mistyped digit (258-7182-544 typed for 258-1182-544) is still the same member.
  let diff = 0;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) diff++;
  return diff <= 1;
}

async function findMatchingRegistration(
  branch: Branch,
  customerName: string,
  membershipNumber?: string | null
): Promise<MatchedRegistration | null> {
  const { data } = await fetchAllRows((a, b) =>
    supabaseAdmin
      .from("cc_genblu_registrations")
      .select("id, customer_name, points_accrued, source, created_at, member_id")
      .eq("branch", branch)
      .order("id")
      .range(a, b),
  );
  // Two different customers can share a name (two "SALIZA BINTI SIDEK" at
  // Setia Alam, Nov 2026): a different membership number on both sides
  // means a different person, so the points never land on the wrong one.
  // A registration with the same membership number wins over a name-only one.
  const named = (data ?? []).filter(
    (r) => namesLikelyMatch(r.customer_name, customerName) && sameMember(r.member_id, membershipNumber) !== false
  );
  const match = named.find((r) => sameMember(r.member_id, membershipNumber) === true) ?? named[0];
  return match
    ? { id: match.id, points_accrued: match.points_accrued, source: match.source, created_at: match.created_at }
    : null;
}

// A new customer's sign-up award is often uploaded twice: once with the
// registration and again as a Point Allocation, on a different screenshot,
// so the duplicate checks can't see it. Same points within a week of
// registering is treated as that one award, so it logs without being added
// to (or, when deleted, taken off) the registration's total.
const SIGNUP_AWARD_WINDOW_DAYS = 7;

function isSignupAwardAlreadyCounted(reg: MatchedRegistration, points: number, transactionDate: string | null): boolean {
  if (reg.source !== "new_customer" || reg.points_accrued !== points || !transactionDate) return false;
  const gapMs = Math.abs(new Date(transactionDate).getTime() - new Date(reg.created_at).getTime());
  return gapMs <= SIGNUP_AWARD_WINDOW_DAYS * 24 * 60 * 60 * 1000;
}

// A plain content hash of the uploaded file — catches the exact same photo
// being uploaded a second time (the failure mode that caused real GenBlu
// customers' points to get double-counted: the same "Points Accrued"
// screenshot uploaded once at registration and again via Point Allocation).
// Not a perceptual hash — a re-photograph of the same phone screen won't
// match, only literally the same file bytes, which is exactly the "staff
// picked the same photo from their gallery twice" case this guards against.
function hashScreenshotBuffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

// The stored copy of a screenshot, shrunk to a small JPEG (see
// compressScreenshotForStorage) so file storage doesn't fill up. Always
// called with the ORIGINAL bytes, after the hash above was already taken
// from them, so duplicate detection keeps working on what staff upload.
// Falls back to the untouched original if shrinking fails for any reason
// (an odd file format) — an oversized photo beats a lost one.
async function screenshotForStorage(buffer: Buffer, original: File, folder: string, prefix = "") {
  const base = `${folder}/${prefix}${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    const body = await compressScreenshotForStorage(buffer);
    return { path: `${base}.jpg`, body, contentType: "image/jpeg" };
  } catch {
    const ext = original.name.split(".").pop() || "jpg";
    return { path: `${base}.${ext}`, body: buffer, contentType: original.type || "image/jpeg" };
  }
}

// Checked across BOTH tables — a customer's award can have been logged as
// a registration/Tracker upload OR a Point Allocation transaction, and the
// duplicate might land in either one, so both need checking regardless of
// which action is currently saving.
// Every branch is checked (Dec 2026): the same award was uploaded at Puncak
// Alam and again at Kapar. The branch argument is kept for the callers.
async function findDuplicateScreenshot(_branch: Branch, hash: string): Promise<{ customerName: string; when: string } | null> {
  const [{ data: regs }, { data: txns }] = await Promise.all([
    supabaseAdmin.from("cc_genblu_registrations").select("customer_name, created_at").eq("screenshot_hash", hash).limit(1),
    supabaseAdmin.from("cc_genblu_transactions").select("customer_name, created_at").eq("screenshot_hash", hash).limit(1),
  ]);
  const hit = regs?.[0] ?? txns?.[0];
  return hit ? { customerName: hit.customer_name, when: hit.created_at } : null;
}

// Catches the case findDuplicateScreenshot can't: the SAME real award
// (same customer, same points, same moment on the GenBlu app) photographed
// or re-selected a second time, which comes out as a different file — a
// re-crop, a re-compression on re-select, a second screenshot of the same
// screen — so its content hash differs even though it's the identical
// event. This is what actually let a real customer's points get added
// twice (TAUFIQ, BSC 9358: 490 became 980) despite the hash check.
//
// A genuinely new, separate award can share a name with an old one (a
// repeat customer), so name alone is never enough — only name + points +
// the exact date and time the GenBlu app itself printed on the screen
// counts as "the same award". Checked against cc_genblu_transactions,
// which is where every points-award screenshot ends up regardless of
// which tab it was uploaded from (Tracker or Point Allocation) — see
// logTrackerAwardAsTransaction and addGenbluTransactionAction.
//
// Every branch is checked, and the GenBlu membership number decides when the
// screenshot shows one (Dec 2026) — see isSameAward.
async function findDuplicateAward(
  _branch: Branch,
  customerName: string,
  points: number,
  transactionDate: string | null | undefined,
  transactionTime: string | null | undefined,
  membershipNumber?: string | null
): Promise<{ customerName: string; when: string } | null> {
  if (!transactionDate || !transactionTime) return null; // nothing to compare "same time" against
  const { data } = await supabaseAdmin
    .from("cc_genblu_transactions")
    .select("customer_name, membership_number, transaction_date, transaction_time, created_at")
    .eq("points", points)
    .eq("transaction_date", transactionDate)
    .eq("transaction_time", transactionTime);
  const hit = (data ?? []).find((t) => isSameAward(t, { customerName, membershipNumber }));
  return hit ? { customerName: hit.customer_name, when: hit.created_at } : null;
}

function duplicateScreenshotMessage(d: { customerName: string; when: string }): string {
  return `This screenshot was already uploaded for ${d.customerName} on ${malaysiaDay(d.when)}. Duplicates are not allowed — the points are already counted.`;
}

function duplicateAwardMessage(d: { customerName: string; when: string }, points: number): string {
  return `${d.customerName} already has these ${points} points uploaded (same date and time on the GenBlu app) on ${malaysiaDay(d.when)}. Duplicates are not allowed — the points are already counted.`;
}

function malaysiaDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", { timeZone: "Asia/Kuala_Lumpur", day: "numeric", month: "short" });
}

// Looser than findDuplicateAward: same name + same points on ANY date. A
// repeat customer can genuinely earn the same points twice, so this only
// ever warns — staff confirm and it goes through.
async function findSameNameSamePoints(
  branch: Branch,
  customerName: string,
  points: number
): Promise<{ customerName: string; count: number; lastDate: string } | null> {
  const { data } = await supabaseAdmin
    .from("cc_genblu_transactions")
    .select("customer_name, transaction_date, created_at")
    .eq("branch", branch)
    .eq("points", points)
    .order("created_at", { ascending: false });
  const hits = (data ?? []).filter((t) => namesLikelyMatch(t.customer_name, customerName));
  if (hits.length === 0) return null;
  const last = hits[0];
  const lastIso = last.transaction_date ?? last.created_at;
  const lastDate = new Date(lastIso).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Asia/Kuala_Lumpur",
  });
  return { customerName: last.customer_name, count: hits.length, lastDate };
}

// Auto-registrations should credit whoever is actually logged in and doing
// the job (their initials, e.g. "Nurul Izzah" -> "NI"), not the mechanic
// assigned to the job — a PIC can register a customer for GenBlu on a job
// that isn't theirs to work on.
function initialsFromName(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

// Strips everything but letters/digits so OCR line breaks or stray
// punctuation between name parts don't break the comparison.
function condensedName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

// Only the first name has to show up on the screenshot, not the whole
// thing — a real customer's name differs from what's typed on the
// jobsheet more often after the first word (a missing middle initial,
// "SUGUMARAN" vs "K SUGUMARAN", a dropped "BIN"/"BINTI", a long
// patronymic like "PILLAI A/L SELLO RAJI" the GenBlu app's own screen
// doesn't have room to show in full) without being a different person at
// all — the given name up front is the part that's actually reliable.
// Checking two words instead of one used to false-flag exactly this kind
// of longer name as a mismatch even when it was genuinely correct; a
// shared first name alone being a coincidence is rare enough in practice
// not to be worth that trade.
//
// Expanded through expandNameConnectors before slicing — a name typed with
// the short "BT"/"B" form (common on a quick jobsheet/registration entry)
// otherwise never matches the GenBlu app's own screen, which spells out
// "BINTI"/"BIN" in full, and gets wrongly flagged as a different customer.
function frontNameForMatch(name: string): string {
  const words = expandNameConnectors(name).split(/\s+/).filter(Boolean).slice(0, 1);
  return condensedName(words.join(" "));
}

// Two different GenBlu screens can carry a points number, and they mean
// opposite things:
//  - A "Points Accrued" confirmation screen is proof of one award (points
//    given this visit) — that ADDS to whatever's on file.
//  - The app's own home screen — "517 / My Reward Points" (number *before*
//    the label, the large figure above the caption) — is the customer's
//    whole current balance. That REPLACES whatever's on file; adding it
//    would double-count everything earned before this upload.
// The home-screen form requires the fuller "reward points" phrase, not
// just "points", so it doesn't grab an unrelated number (phone number,
// expiry year) sitting near a stray mention of the word "points".
type PointsReading = { value: number; isBalance: boolean };

// The home screen's points card sits directly beside a "membership expires
// on <date>" card — OCR's linear reading order can jumble the two enough
// that the expiry year (e.g. "2028") ends up textually closer to "Reward
// Points" than the real points figure, and a proximity-based text regex
// grabs the year instead. The actual page geometry doesn't lie, though:
// the points number always sits directly above the words "Reward Points"
// in roughly the same column — so when word positions are available, find
// it that way first, and only fall back to a text-only guess when they're
// not (e.g. the Tesseract engine hands back less reliable boxes).
// A brand-new customer's points figure is "0" — at the small font size
// this card prints it at, OCR (especially off a real camera photo of the
// screen rather than a clean digital screenshot) very readily misreads
// the lone digit as the letter "O" instead. Normalizing O/o to 0 before
// checking whether a candidate word is numeric catches that specific,
// common-for-this-page misread without opening the door to any other
// letter being mistaken for a digit.
function normalizeDigitLookalikes(token: string): string {
  return token.replace(/[Oo]/g, "0");
}

// The GenBlu app can be set to Bahasa Malaysia — "Reward Points" becomes
// "Mata Ganjaran" (literally "points reward"), so "ganjaran" (Malay for
// "reward") is anchored on the same way "reward" is for the English screen.
function findPointsAboveLabel(words: PositionedWord[]): number | null {
  const rewardIdx = words.findIndex((w) => /^(reward|ganjaran)$/i.test(w.text));
  if (rewardIdx === -1) return null;
  const label = words[rewardIdx];
  const numeric = words.filter(
    (w) => /^[\d,]+$/.test(normalizeDigitLookalikes(w.text)) && w.yCenter < label.yCenter - label.height * 0.3
  );
  if (numeric.length === 0) return null;
  // Same column as the label first (a big card's number sits above its own
  // caption, not the neighboring card's) — widen to "anything above" only
  // if nothing lines up horizontally.
  const sameColumn = numeric.filter((w) => Math.abs(w.x - label.x) < label.height * 6);
  const pool = sameColumn.length > 0 ? sameColumn : numeric;
  const closest = pool.reduce((a, b) => (b.yCenter > a.yCenter ? b : a));
  const num = Number(normalizeDigitLookalikes(closest.text).replace(/,/g, ""));
  return Number.isNaN(num) ? null : num;
}

function extractPointsAccrued(text: string, words: PositionedWord[] = []): PointsReading | null {
  // Tried before the plain text regex below, not after — the home screen
  // this feeds a "Reward" label only exists on, and the whole reason
  // findPointsAboveLabel exists (see its own comment) is that the naive
  // text regex can grab the neighboring "membership expires on" card's
  // date instead of the real points figure. Checking position first means
  // that safeguard actually gets a chance to run, rather than the text
  // regex already having (wrongly) matched something before it's tried.
  const fromPosition = findPointsAboveLabel(words);
  if (fromPosition !== null) return { value: fromPosition, isBalance: true };

  const labeled = text.match(/(?:points|ganjaran)[^\d]{0,20}(\d[\d,]{0,6})/i);
  if (labeled) {
    const num = Number(labeled[1].replace(/,/g, ""));
    if (!Number.isNaN(num)) return { value: num, isBalance: false };
  }

  // Text-only fallback — same expiry-stripping safety net as before, for
  // whenever word positions aren't available at all.
  const withoutExpiry = text.replace(/expir\w*[^\n]{0,60}/gi, "");
  const homeScreen = withoutExpiry.match(/(\d[\d,]{0,6})[^\d]{0,20}reward\s+points/i);
  if (homeScreen) {
    const num = Number(homeScreen[1].replace(/,/g, ""));
    if (!Number.isNaN(num)) return { value: num, isBalance: true };
  }
  return null;
}

// Applies a reading the way its kind requires — set the DB directly to a
// balance reading, or add an award reading on top of whatever's there.
function applyPointsReading(current: number | null, reading: PointsReading | null): number | null {
  if (!reading) return current;
  return reading.isBalance ? reading.value : (current ?? 0) + reading.value;
}

// Registering (or updating) a Tracker entry with a screenshot showing a
// genuine award ("Points Accrued: X", not a synced home-screen balance —
// see PointsReading above) is the same real-world event as logging a Point
// Allocation, so it's mirrored into cc_genblu_transactions too — otherwise
// the Tracker's running total moves but the Allocation log never shows
// where those points actually came from, and the two views don't tally.
// A balance reading is deliberately excluded: it's syncing a total that
// may already include awards logged elsewhere (or logged before this
// system existed), not a new award happening right now.
//
// Only ever INSERTS a transaction row — never touches cc_genblu_registrations
// itself, since the caller already applied this same reading to the
// Tracker row directly (via applyPointsReading). Doing both would double
// the points on the Tracker card.
async function logTrackerAwardAsTransaction(input: {
  branch: Branch;
  customerName: string;
  screenshotPath: string;
  screenshotHash: string;
  points: number;
  uploadedBy: string;
  // A Tracker screenshot is often the very same "Transaction Details" style
  // screen a Point Allocation upload reads — when analyzeGenbluScreenshot
  // manages to pull these off it too, they're worth keeping instead of
  // leaving the mirrored entry blank where a real one wouldn't be.
  membershipNumber?: string | null;
  productCategory?: string | null;
  transactionDate?: string | null;
  transactionTime?: string | null;
  serviceCoupon?: boolean;
}): Promise<void> {
  await supabaseAdmin.from("cc_genblu_transactions").insert({
    branch: input.branch,
    customer_name: input.customerName,
    membership_number: input.membershipNumber ?? null,
    product_category: input.productCategory ?? null,
    points: input.points,
    transaction_date: input.transactionDate ?? null,
    transaction_time: input.transactionTime ?? null,
    service_coupon: input.serviceCoupon ?? false,
    screenshot_path: input.screenshotPath,
    screenshot_hash: input.screenshotHash,
    uploaded_by: input.uploadedBy,
  });
}

// The GenBlu app screenshot should show the same customer's name — read it
// with the same OCR used for jobsheet scans, check it appears somewhere on
// the screenshot, and pull out the real points balance while we're at it
// (one OCR pass covers both checks). Also tries the same membership/
// category/date/time reads a Point Allocation upload does — a Tracker
// screenshot often turns out to be the identical "Transaction Details"
// screen, just used for a different purpose here, so the mirrored
// Allocation entry (see logTrackerAwardAsTransaction) can carry the same
// detail a normal upload would instead of leaving it blank.
async function analyzeGenbluScreenshot(
  screenshot: File,
  customerName: string
): Promise<{
  nameMatches: boolean;
  pointsReading: PointsReading | null;
  membershipNumber: string | null;
  productCategory: string | null;
  transactionDate: string | null;
  transactionTime: string | null;
  // The name as it's actually printed on the screenshot (same "Awarded
  // to"/header read a Point Allocation upload uses) — the Allocation entry
  // this mirrors into should carry whichever account the screenshot itself
  // shows, not necessarily the customer name typed on the jobsheet (a
  // spouse's account, a middle name spelled differently, etc.). Falls back
  // to the typed name if nothing could be read off the photo.
  screenshotCustomerName: string;
}> {
  const buffer = Buffer.from(await screenshot.arrayBuffer());
  const base64 = buffer.toString("base64");
  const { text, words } = await extractTextAndWordsFromImage(base64);
  const condensed = frontNameForMatch(customerName);
  const nameMatches = !condensed || condensedName(text).includes(condensed);
  return {
    nameMatches,
    pointsReading:
      extractPointsAccrued(text, words) ??
      ((n) => (n === null ? null : { value: n, isBalance: false }))(extractPointsFromSales(text)),
    membershipNumber: extractMembershipNumber(text),
    productCategory: extractProductCategory(text),
    transactionDate: extractTransactionDate(text),
    transactionTime: extractTransactionTime(text),
    screenshotCustomerName: extractTransactionCustomerName(text) || customerName,
  };
}

// The GenBlu app's home screen (used when registering a brand new customer
// with no jobsheet on file to pull a name from) prints the customer's name
// as the very first line, directly above their phone number — anchoring on
// that phone-number line is far more reliable than guessing which of many
// all-caps-looking lines on a busy home screen (menu labels, promo banners)
// is actually the name.
function extractHomeScreenCustomerName(text: string): string | null {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const isNameLine = (l: string) => /^[A-Za-z][A-Za-z .'-]{1,}$/.test(l);
  // Once a name line is already found, a further wrapped line above it
  // has to match the app's own all-caps display style for the name — a
  // real photo of the screen (glare, the header illustration, a cracked
  // screen protector) can misread a stray line above it as ordinary
  // letters-only text too (background text behind the phone bleeding
  // through, an odd glyph from the header graphic), and those come back
  // lowercase/mixed-case rather than matching the name's own casing.
  const isUppercaseNameLine = (l: string) => /^[A-Z][A-Z .'-]{1,}$/.test(l);
  const phoneIdx = lines.findIndex((l) => /^\d{2,4}[-\s]\d{3,4}[-\s]\d{3,4}$/.test(l));

  if (phoneIdx > 0) {
    // A camera photo of the screen (as opposed to a clean digital
    // screenshot) often has one stray misread character sitting directly
    // between the name and the phone number — a smudge or glare artifact
    // in the header graphic behind them, not real content. Tolerated once
    // (bounded to a short, 1-2 character line) before giving up entirely.
    let start = phoneIdx - 1;
    if (start >= 0 && !isNameLine(lines[start]) && lines[start].length <= 2) start--;

    // A long name sometimes wraps across two lines on the app's home
    // screen — walk backward from there, joining every consecutive
    // name-shaped line above it, not just the one right next to it (which
    // grabbed only the first word of a wrapped name).
    const nameLines: string[] = [];
    for (let i = start; i >= 0 && nameLines.length < 3; i--) {
      const matches = nameLines.length === 0 ? isNameLine(lines[i]) : isUppercaseNameLine(lines[i]);
      if (!matches) break;
      nameLines.unshift(lines[i]);
    }
    if (nameLines.length > 0) return nameLines.join(" ");
  }

  // Fallback — the name always sits at the very top of this screen, so
  // join whichever of the first few lines look like name text.
  const topNameLines = lines.slice(0, 3).filter(isNameLine);
  return topNameLines.length > 0 ? topNameLines.join(" ") : null;
}

// A short, human-readable preview of whatever points figure OCR found on
// the screenshot — shown to staff so they can see what was read (and catch
// a bad read) instead of the number silently applying itself on submit.
function pointsPreviewText(reading: PointsReading | null): string | null {
  if (!reading) return null;
  return reading.isBalance
    ? `${reading.value.toLocaleString()} points (current balance shown on screen)`
    : `${reading.value.toLocaleString()} points awarded`;
}

export type GenbluHomeScreenScan = {
  customerName: string | null;
  points: number | null;
  // True when the points figure read off the screen is a running account
  // balance rather than a one-time award amount — the app shows both,
  // worded almost identically, and a caller displaying this needs to know
  // which one it's showing.
  pointsIsBalance: boolean | null;
  membershipNumber: string | null;
};

// Shared by the staff-facing action below and the external /api/genblu-scan
// endpoint (see that route for why an outside caller needs this at all) —
// no staff-session check here, since that's not meaningful for a
// server-to-server API call; each caller enforces whatever auth actually
// applies to it.
async function analyzeGenbluHomeScreen(buffer: Buffer): Promise<GenbluHomeScreenScan> {
  const base64 = buffer.toString("base64");
  const { text, words } = await extractTextAndWordsFromImage(base64);
  const pointsReading = extractPointsAccrued(text, words);
  return {
    customerName: extractHomeScreenCustomerName(text),
    points: pointsReading?.value ?? null,
    pointsIsBalance: pointsReading?.isBalance ?? null,
    // Best-effort: this label search was built against the app's
    // Transaction Details screen (see extractMembershipNumber), not this
    // home screen specifically — included anyway since the same "Membership
    // Number: ..." label is a plausible match here too, and there's no
    // better home-screen-specific extractor of our own to fall back to.
    membershipNumber: extractMembershipNumber(text),
  };
}

// Called as soon as a mechanic picks a screenshot in the "No Jobsheet — New
// Customer" flow, so the name field can fill itself in instead of asking
// staff to retype what's already on the screen they just uploaded — and so
// the points figure that'll be saved is visible up front, not just applied
// silently on submit.
export async function scanGenbluScreenshotForNameAction(
  screenshot: File
): Promise<{ customerName: string | null; pointsPreview: string | null }> {
  await requireApproved();
  try {
    const buffer = Buffer.from(await screenshot.arrayBuffer());
    const scan = await analyzeGenbluHomeScreen(buffer);
    return {
      customerName: scan.customerName,
      pointsPreview: pointsPreviewText(
        scan.points === null ? null : { value: scan.points, isBalance: scan.pointsIsBalance ?? false }
      ),
    };
  } catch {
    return { customerName: null, pointsPreview: null };
  }
}

// Quick check the moment staff pick a GenBlu screenshot, before saving:
// "earned" = a points-earned screen (it will go into GenBlu Allocations),
// "balance" = the app home screen showing the whole balance (it won't),
// "unknown" = no points could be read. Same reader the save uses, so the
// answer here always matches what happens on save.
export async function checkGenbluScreenshotAction(
  screenshot: File
): Promise<{ kind: "earned" | "balance" | "unknown"; points: number | null; customerName: string | null }> {
  await requireApproved();
  try {
    const buffer = Buffer.from(await screenshot.arrayBuffer());
    const { text, words } = await extractTextAndWordsFromImage(buffer.toString("base64"));
    const customerName = extractTransactionCustomerName(text) || extractHomeScreenCustomerName(text) || null;
    // The transaction-screen reader first: it's what "Points from a service"
    // uses on save, so a screen it can read always shows as "earned" here.
    const awarded = extractTransactionPoints(text) ?? extractPointsFromSales(text);
    if (awarded !== null && awarded > 0) return { kind: "earned", points: awarded, customerName };
    const reading = extractPointsAccrued(text, words);
    if (!reading) return { kind: "unknown", points: null, customerName };
    return { kind: reading.isBalance ? "balance" : "earned", points: reading.value, customerName };
  } catch {
    return { kind: "unknown", points: null, customerName: null };
  }
}

// Called by app/api/genblu-scan/route.ts — the actual scanning logic a
// partner's own app can call instead of running its own (weaker) OCR on a
// GenBlu home-screen screenshot.
export async function analyzeGenbluHomeScreenForApi(buffer: Buffer): Promise<GenbluHomeScreenScan> {
  return analyzeGenbluHomeScreen(buffer);
}

// sinceDate (an ISO date, e.g. "2026-03-01") bounds the query to
// registrations created on or after it — left undefined for every caller
// that genuinely needs full history (CSV export, the duplicate/name-match
// checks), and passed only by the /genblu Tracker page's own default view,
// which doesn't need to load and re-sign a screenshot URL for every
// registration ever made just to render "recent activity".
export async function getGenbluRegistrations(branch: Branch, sinceDate?: string): Promise<GenbluRegistration[]> {
  await requireApproved();
  const { data, error } = await fetchAllRows((a, b) => {
    let query = supabaseAdmin.from("cc_genblu_registrations").select("*").eq("branch", branch);
    if (sinceDate) query = query.gte("created_at", sinceDate);
    return query.order("created_at", { ascending: false }).order("id").range(a, b);
  });
  if (error) throw new Error(error.message);
  return (data as Row[]).map(toReg);
}

// Same as getGenbluRegistrations, but merged across all 3 branches for the
// "All Branches" combined view.
export async function getAllBranchesGenbluRegistrations(sinceDate?: string): Promise<GenbluRegistration[]> {
  const perBranch = await Promise.all(BRANCHES.map(({ value }) => getGenbluRegistrations(value, sinceDate)));
  return perBranch.flat().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

// getGenbluPlateSet moved to lib/genblu-plates.ts — this file's own
// tesseract.js/sharp imports (for screenshot OCR) made it too heavy for
// repairs-actions.ts to import just for that one query.

// One request for any number of screenshots (path -> signed URL). Signing
// them one call at a time meant hundreds of separate round trips on the
// Tracker/Allocation pages — the batch call is a single one.
// Screenshot links are made on demand (when someone opens one) and only for
// signed-in staff — these are callable straight from the browser.
export async function getScreenshotUrls(paths: string[]): Promise<Record<string, string>> {
  await requireApproved();
  const unique = [...new Set(paths.filter(Boolean))];
  if (unique.length === 0) return {};
  const { data, error } = await supabaseAdmin.storage.from(BUCKET).createSignedUrls(unique, 60 * 60);
  if (error || !data) return {};
  const out: Record<string, string> = {};
  for (const item of data) if (item.path && item.signedUrl) out[item.path] = item.signedUrl;
  return out;
}

export async function getScreenshotUrl(path: string): Promise<string | null> {
  await requireApproved();
  const { data, error } = await supabaseAdmin.storage.from(BUCKET).createSignedUrl(path, 60 * 60);
  if (error) return null;
  return data.signedUrl;
}

// GenBlu points: 1 point per RM1 spent. Points aren't stored — they're
// computed on the fly by matching a registration's customer name (case/
// whitespace-insensitive) against completed Walk-in job spending, so a
// customer's total always reflects every job they've ever had, past or
// future, without a separate ledger to keep in sync.
export async function getGenbluPointsByName(): Promise<Record<string, number>> {
  const { data, error } = await fetchAllRows((a, b) =>
    supabaseAdmin
      .from("cc_repair_jobs")
      .select("customer_name, revenue_amount")
      .eq("job_type", "Walk-in")
      .order("id")
      .range(a, b),
  );
  if (error) throw new Error(error.message);

  const points: Record<string, number> = {};
  for (const row of data ?? []) {
    const key = normalizeName(row.customer_name ?? "");
    if (!key) continue;
    points[key] = (points[key] ?? 0) + Number(row.revenue_amount);
  }
  return points;
}

export async function addGenbluRegistrationAction(formData: FormData): Promise<{ error: string } | void> {
  const user = await requireApproved();
  const branch = String(formData.get("branch") || "") as Branch;
  assertCanEditBranch(user, branch);

  const salespersonName = String(formData.get("salesperson_name") || "").trim();
  const salespersonCode = String(formData.get("salesperson_code") || "").trim();
  const customerName = String(formData.get("customer_name") || "").trim();
  const customerPlateNo = String(formData.get("customer_plate_no") || "").trim();
  const screenshot = formData.get("screenshot") as File | null;

  if (!salespersonName || !customerPlateNo) {
    return { error: "Fill in the salesperson name and plate number." };
  }

  let screenshotPath: string | null = null;
  let screenshotHash: string | null = null;
  let pointsAccrued: number | null = null;
  let analysis: Awaited<ReturnType<typeof analyzeGenbluScreenshot>> | null = null;
  if (screenshot && screenshot.size > 0) {
    const buffer = Buffer.from(await screenshot.arrayBuffer());
    screenshotHash = hashScreenshotBuffer(buffer);
    // Same screenshot = same award, blocked like every other GenBlu upload.
    const duplicate = await findDuplicateScreenshot(branch, screenshotHash);
    if (duplicate) return { error: duplicateScreenshotMessage(duplicate) };
    const stored = await screenshotForStorage(buffer, screenshot, branch);
    const path = stored.path;
    // OCR and the storage upload don't depend on each other — run them
    // together instead of waiting for OCR before even starting the upload.
    const [result, uploadResult] = await Promise.all([
      // Points extraction is a bonus, not a requirement — don't block the
      // registration if OCR hiccups.
      analyzeGenbluScreenshot(screenshot, customerName).catch(() => null),
      supabaseAdmin.storage.from(BUCKET).upload(path, stored.body, { contentType: stored.contentType }),
    ]);
    if (uploadResult.error) return { error: `Couldn't upload the screenshot: ${uploadResult.error.message}` };
    // Same award on a different screenshot (re-photographed or re-cropped).
    const reading = result?.pointsReading ?? null;
    if (reading && !reading.isBalance) {
      const dup = await findDuplicateAward(
        branch,
        result?.screenshotCustomerName ?? customerName,
        reading.value,
        result?.transactionDate,
        result?.transactionTime,
        result?.membershipNumber
      );
      if (dup) return { error: duplicateAwardMessage(dup, reading.value) };
    }
    screenshotPath = path;
    pointsAccrued = applyPointsReading(null, result?.pointsReading ?? null);
    analysis = result;
  }

  const { error } = await supabaseAdmin.from("cc_genblu_registrations").insert({
    branch,
    salesperson_name: salespersonName,
    salesperson_code: salespersonCode.toUpperCase(),
    customer_name: customerName,
    customer_plate_no: customerPlateNo,
    screenshot_path: screenshotPath,
    screenshot_hash: screenshotHash,
    points_accrued: pointsAccrued,
  });
  if (error) return { error: error.message };
  // Same screenshot proves an actual award event, not just a Tracker
  // update — mirror it into Point Allocation too, so the two views tally.
  if (analysis?.pointsReading && !analysis.pointsReading.isBalance && screenshotPath && screenshotHash) {
    await logTrackerAwardAsTransaction({
      branch,
      customerName: analysis.screenshotCustomerName,
      screenshotPath,
      screenshotHash,
      points: analysis.pointsReading.value,
      uploadedBy: salespersonName,
      membershipNumber: analysis.membershipNumber,
      productCategory: analysis.productCategory,
      transactionDate: analysis.transactionDate,
      transactionTime: analysis.transactionTime,
    });
  }
  await logActivity(user, "Added GenBlu registration", `${customerName} (${branch})`);
  revalidatePath("/genblu");
}

export async function updateGenbluRegistrationAction(
  id: string,
  branch: Branch,
  input: {
    salespersonName: string;
    salespersonCode: string;
    customerName: string;
    customerPlateNo: string;
    // Only present when the PIC picked a new file — the existing
    // screenshot (and its path) is left untouched otherwise, since most
    // edits are just fixing a typo'd name and shouldn't wipe the photo.
    screenshot?: File | null;
    // Set once staff confirm "yes, upload it anyway" past a duplicate-award
    // warning — see findDuplicateAward. This is exactly the path that let a
    // real customer's points get doubled (TAUFIQ, BSC 9358: 490 -> 980): an
    // edit that re-attached a screenshot of the SAME award added its points
    // to the running total a second time.
    confirmDuplicate?: boolean;
  }
): Promise<{ error: string } | { warning: string } | void> {
  const user = await requireApproved();
  assertCanEditBranch(user, branch);

  const salespersonName = input.salespersonName.trim();
  const customerPlateNo = input.customerPlateNo.trim();
  const customerName = input.customerName.trim();
  if (!salespersonName || !customerPlateNo) {
    return { error: "Fill in the salesperson name and plate number." };
  }

  const { data: existing } = await supabaseAdmin
    .from("cc_genblu_registrations")
    .select("customer_name, screenshot_path, name_mismatch_remark, points_accrued")
    .eq("id", id)
    .single();

  const update: Record<string, string | number | null> = {
    salesperson_name: salespersonName,
    salesperson_code: input.salespersonCode.trim().toUpperCase(),
    customer_name: customerName,
    customer_plate_no: customerPlateNo,
  };

  let newScreenshotPath: string | null = null;
  let newScreenshotHash: string | null = null;
  let analysis: Awaited<ReturnType<typeof analyzeGenbluScreenshot>> | null = null;
  if (input.screenshot && input.screenshot.size > 0) {
    const buffer = Buffer.from(await input.screenshot.arrayBuffer());
    newScreenshotHash = hashScreenshotBuffer(buffer);
    const stored = await screenshotForStorage(buffer, input.screenshot, branch);
    const path = stored.path;
    // OCR and the storage upload don't depend on each other — run them
    // together.
    const [result, uploadResult] = await Promise.all([
      // Points extraction is a bonus, not a requirement — don't block the save.
      analyzeGenbluScreenshot(input.screenshot, customerName).catch(() => null),
      supabaseAdmin.storage.from(BUCKET).upload(path, stored.body, { contentType: stored.contentType }),
    ]);
    if (uploadResult.error) return { error: `Couldn't upload the screenshot: ${uploadResult.error.message}` };
    analysis = result;

    // Same real award re-attached a second time (a re-photograph, or the
    // same photo re-selected from the gallery — a different file, so it
    // isn't caught by matching the exact bytes) would otherwise add these
    // points to the running total again. See findDuplicateAward.
    const reading = analysis?.pointsReading ?? null;
    if (reading && !reading.isBalance) {
      const dup = await findDuplicateAward(
        branch,
        analysis?.screenshotCustomerName ?? customerName,
        reading.value,
        analysis?.transactionDate,
        analysis?.transactionTime,
        analysis?.membershipNumber
      );
      if (dup) {
        return {
          error: duplicateAwardMessage(dup, reading.value),
        };
      }
    }

    newScreenshotPath = path;
    update.screenshot_path = path;
    update.screenshot_hash = newScreenshotHash;
    update.points_accrued = applyPointsReading(existing?.points_accrued ?? null, analysis?.pointsReading ?? null);
    // A freshly uploaded screenshot re-settles whether the name actually
    // matches — clears a stale mismatch note if it now does, instead of
    // leaving an old explanation sitting on a record that no longer needs
    // one just because the photo was refreshed.
    if (analysis?.nameMatches) update.name_mismatch_remark = null;
  } else if (
    existing?.name_mismatch_remark &&
    existing.screenshot_path &&
    normalizeName(customerName) !== normalizeName(existing.customer_name)
  ) {
    // The name itself was corrected (a typo fix, most commonly — "Bin" vs
    // "Binti", a dropped word) and there's already a mismatch note on file
    // from whatever the name looked like at the time it was first flagged.
    // Re-reading the existing screenshot against the corrected name is the
    // only way to tell whether that flag is still accurate or just stale —
    // otherwise a fixed typo keeps showing an old warning that no longer
    // reflects the record as it stands now.
    try {
      const { data: file } = await supabaseAdmin.storage.from(BUCKET).download(existing.screenshot_path);
      if (file) {
        const buffer = Buffer.from(await file.arrayBuffer());
        const { text } = await extractTextAndWordsFromImage(buffer.toString("base64"));
        const condensed = frontNameForMatch(customerName);
        if (!condensed || condensedName(text).includes(condensed)) update.name_mismatch_remark = null;
      }
    } catch {
      // Best-effort — leave the existing remark as-is if the re-check fails.
    }
  }

  const { error } = await supabaseAdmin.from("cc_genblu_registrations").update(update).eq("id", id);
  if (error) return { error: error.message };
  // A newly uploaded screenshot showing a genuine award is the same real
  // event whether it came in through Add or Edit — mirror it into Point
  // Allocation here too, so editing an existing Tracker entry with a fresh
  // screenshot tallies the same way adding one does.
  if (analysis?.pointsReading && !analysis.pointsReading.isBalance && newScreenshotPath && newScreenshotHash) {
    await logTrackerAwardAsTransaction({
      branch,
      customerName: analysis.screenshotCustomerName,
      screenshotPath: newScreenshotPath,
      screenshotHash: newScreenshotHash,
      points: analysis.pointsReading.value,
      uploadedBy: salespersonName,
      membershipNumber: analysis.membershipNumber,
      productCategory: analysis.productCategory,
      transactionDate: analysis.transactionDate,
      transactionTime: analysis.transactionTime,
    });
  }
  await logActivity(user, "Updated GenBlu registration", `${customerName} (${branch})`);
  revalidatePath("/genblu");
}

export async function deleteGenbluRegistrationAction(id: string, branch: Branch): Promise<void> {
  const user = await requireApproved();
  assertCanEditBranch(user, branch);
  const { data: reg } = await supabaseAdmin.from("cc_genblu_registrations").select("customer_name").eq("id", id).single();
  const { error } = await supabaseAdmin.from("cc_genblu_registrations").delete().eq("id", id);
  if (error) throw new Error(error.message);
  await logActivity(user, "Deleted GenBlu registration", `${reg?.customer_name ?? id} (${branch})`);
  revalidatePath("/genblu");
}

// Checked from the Walk-in job form as soon as the PIC says the customer
// has GenBlu, so the form knows whether to ask for a screenshot (new
// customer) or skip it (already registered, screenshot already on file).
export async function checkGenbluRegisteredAction(branch: Branch, customerName: string): Promise<boolean> {
  await requireApproved();
  const name = normalizeName(customerName);
  if (!name) return false;

  const { data, error } = await fetchAllRows((a, b) =>
    supabaseAdmin.from("cc_genblu_registrations").select("customer_name").eq("branch", branch).order("id").range(a, b),
  );
  if (error) return false;

  return (data ?? []).some((r) => normalizeName(r.customer_name) === name);
}

// Called from the Walk-in job form when the PIC confirms the customer has
// GenBlu installed. Finds an existing registration for this customer (by
// name, case/whitespace-insensitive, within the branch) and leaves it
// alone, or creates one (with the screenshot the PIC just uploaded) so
// they start showing up in the tracker — points are computed separately
// from their job spending, not stored here.
export async function ensureGenbluRegistrationAction(input: {
  branch: Branch;
  customerName: string;
  customerPlateNo: string;
  screenshot?: File | null;
  // Set once staff confirm "yes, upload it anyway" past a duplicate-photo
  // warning — see findDuplicateScreenshot.
  confirmDuplicate?: boolean;
  // Staff's note explaining a name mismatch (e.g. "wife's genblu") — once
  // set, the registration goes through even though the screenshot's name
  // doesn't match the customer, instead of the upload being blocked.
  nameMismatchRemark?: string;
  // Only meaningful for the mirrored Allocation entry (see
  // logTrackerAwardAsTransaction) — whether this points award was
  // redeemed via a service coupon.
  serviceCoupon?: boolean;
  // Ticked on the jobsheet form when staff signed the customer up for
  // GenBlu at this visit — lands in New Registration (Admin) instead of
  // the Tracker.
  newRegistration?: boolean;
}): Promise<{ error: string } | { warning: string } | { nameMismatch: true; message: string } | { created: boolean }> {
  const user = await requireApproved();
  assertCanEditBranch(user, input.branch);

  const customerName = input.customerName.trim();
  if (!customerName) return { error: "Customer name is required to register GenBlu." };

  const { data: existing, error: fetchError } = await fetchAllRows((a, b) =>
    supabaseAdmin.from("cc_genblu_registrations").select("id, customer_name").eq("branch", input.branch).order("id").range(a, b),
  );
  if (fetchError) return { error: fetchError.message };

  const match = (existing ?? []).find((r) => normalizeName(r.customer_name) === normalizeName(customerName));
  if (match) return { created: false };

  let screenshotPath: string | null = null;
  let screenshotHash: string | null = null;
  let pointsAccrued: number | null = null;
  let analysis: Awaited<ReturnType<typeof analyzeGenbluScreenshot>> | null = null;
  const screenshot = input.screenshot;
  if (screenshot && screenshot.size > 0) {
    const buffer = Buffer.from(await screenshot.arrayBuffer());
    const hash = hashScreenshotBuffer(buffer);
    // Same screenshot = same award. Blocked outright (Dec 2026): staff kept
    // pressing "upload anyway" and the points got counted 2-3 times.
    const duplicate = await findDuplicateScreenshot(input.branch, hash);
    if (duplicate) return { error: duplicateScreenshotMessage(duplicate) };

    const stored = await screenshotForStorage(buffer, screenshot, input.branch);
    const path = stored.path;
    // The name-match check and the storage upload don't depend on each
    // other, so run them together — on a mismatch the upload is simply
    // discarded (its path never gets saved anywhere), same as any other
    // save that fails after the file is already uploaded.
    const [result, uploadResult] = await Promise.all([
      analyzeGenbluScreenshot(screenshot, customerName).catch(() => null),
      supabaseAdmin.storage.from(BUCKET).upload(path, stored.body, { contentType: stored.contentType }),
    ]);
    if (uploadResult.error) return { error: `Couldn't upload the GenBlu screenshot: ${uploadResult.error.message}` };
    // If the OCR check itself fails (e.g. Vision hiccup), don't block the
    // registration over it — just skip the verification. A genuine
    // mismatch no longer blocks either — a customer using someone else's
    // GenBlu account (a spouse's, say) is a real case, not a mistake — but
    // it does need staff to confirm with a short note first.
    const nameMatches = result?.nameMatches ?? true;
    if (!nameMatches && !input.nameMismatchRemark?.trim()) {
      return {
        nameMismatch: true,
        message: `The name on the GenBlu screenshot doesn't match "${customerName}" — add a quick note explaining why (e.g. "wife's GenBlu") to continue.`,
      };
    }
    // Same award on a different screenshot (re-photographed or re-cropped) —
    // on 12 Dec 2026 one got through here twice.
    const reading = result?.pointsReading ?? null;
    if (reading && !reading.isBalance) {
      const dup = await findDuplicateAward(
        input.branch,
        result?.screenshotCustomerName ?? customerName,
        reading.value,
        result?.transactionDate,
        result?.transactionTime,
        result?.membershipNumber
      );
      if (dup) return { error: duplicateAwardMessage(dup, reading.value) };
    }
    pointsAccrued = applyPointsReading(null, result?.pointsReading ?? null);
    analysis = result;
    screenshotPath = path;
    screenshotHash = hash;
  }

  const { error } = await supabaseAdmin.from("cc_genblu_registrations").insert({
    branch: input.branch,
    salesperson_name: user.name,
    salesperson_code: initialsFromName(user.name),
    customer_name: customerName,
    customer_plate_no: input.customerPlateNo.trim(),
    name_mismatch_remark: input.nameMismatchRemark?.trim() || null,
    screenshot_path: screenshotPath,
    screenshot_hash: screenshotHash,
    points_accrued: pointsAccrued,
    source: input.newRegistration ? "new_customer" : "has_jobsheet",
  });
  if (error) return { error: error.message };
  // Same screenshot proves an actual award event, not just a Tracker
  // update — mirror it into Point Allocation too, so the two views tally.
  if (analysis?.pointsReading && !analysis.pointsReading.isBalance && screenshotPath && screenshotHash) {
    await logTrackerAwardAsTransaction({
      branch: input.branch,
      customerName: analysis.screenshotCustomerName,
      screenshotPath,
      screenshotHash,
      points: analysis.pointsReading.value,
      uploadedBy: user.name,
      membershipNumber: analysis.membershipNumber,
      productCategory: analysis.productCategory,
      transactionDate: analysis.transactionDate,
      transactionTime: analysis.transactionTime,
      serviceCoupon: input.serviceCoupon,
    });
  }
  await logActivity(
    user,
    input.newRegistration ? "New GenBlu registration (admin, from jobsheet)" : "Registered GenBlu (from jobsheet)",
    `${customerName} (${input.branch})`
  );
  revalidatePath("/genblu");
  return { created: true };
}

// Used by the standalone phone Upload page, where uploading the photo IS
// the action — unlike ensureGenbluRegistrationAction (which skips the
// upload once a customer is already registered, since the jobsheet form
// that calls it only needs the screenshot once), this always attaches the
// screenshot: onto the existing registration if the customer already has
// one (adding this screenshot's points to their running total — see the
// comment below), or a newly created one otherwise.
export async function attachGenbluScreenshotAction(input: {
  branch: Branch;
  customerName: string;
  customerPlateNo: string;
  screenshot: File;
  // Which of GenbluQuickForm's two modes this came from — only used on a
  // new registration; an existing one keeps whatever source it already has.
  hasJobsheet: boolean;
  // Set once staff confirm "yes, upload it anyway" past a duplicate-photo
  // warning — see findDuplicateScreenshot.
  confirmDuplicate?: boolean;
  // Staff's note explaining a name mismatch (e.g. "wife's genblu") — once
  // set, the upload goes through even though the screenshot's name doesn't
  // match the customer, instead of being blocked.
  nameMismatchRemark?: string;
  // Only meaningful for the mirrored Allocation entry (see
  // logTrackerAwardAsTransaction) — whether this visit's points were
  // redeemed via a service coupon, same checkbox the dedicated Point
  // Allocation upload has.
  serviceCoupon?: boolean;
}): Promise<{ error: string } | { warning: string } | { nameMismatch: true; message: string } | { updated: boolean }> {
  const user = await requireApproved();
  assertCanEditBranch(user, input.branch);

  const customerName = input.customerName.trim();
  if (!customerName) return { error: "Customer name is required." };
  if (input.screenshot.size === 0) return { error: "Pick a screenshot to upload." };

  const buffer = Buffer.from(await input.screenshot.arrayBuffer());
  const hash = hashScreenshotBuffer(buffer);
  // Same screenshot = same award. Blocked outright (Dec 2026): staff kept
  // pressing "upload anyway" and the points got counted 2-3 times.
  const duplicate = await findDuplicateScreenshot(input.branch, hash);
  if (duplicate) return { error: duplicateScreenshotMessage(duplicate) };

  const stored = await screenshotForStorage(buffer, input.screenshot, input.branch);
  const path = stored.path;
  // The name-match check and the storage upload don't depend on each
  // other, so run them together instead of one after the other.
  const [analysis, uploadResult] = await Promise.all([
    analyzeGenbluScreenshot(input.screenshot, customerName).catch(() => null),
    supabaseAdmin.storage.from(BUCKET).upload(path, stored.body, { contentType: stored.contentType }),
  ]);
  if (uploadResult.error) return { error: `Couldn't upload the screenshot: ${uploadResult.error.message}` };
  const nameMatches = analysis?.nameMatches ?? true;
  if (!nameMatches && !input.nameMismatchRemark?.trim()) {
    return {
      nameMismatch: true,
      message: `The name on the screenshot doesn't match "${customerName}" — add a quick note explaining why (e.g. "wife's GenBlu") to continue.`,
    };
  }
  const pointsReading = analysis?.pointsReading ?? null;

  // Same real award uploaded a second time (a re-photograph or a re-select
  // from the gallery — a different file, so the exact-hash check above
  // doesn't catch it) would otherwise add these points to the running
  // total again — see findDuplicateAward.
  if (pointsReading && !pointsReading.isBalance) {
    const dup = await findDuplicateAward(
      input.branch,
      analysis?.screenshotCustomerName ?? customerName,
      pointsReading.value,
      analysis?.transactionDate,
      analysis?.transactionTime,
      analysis?.membershipNumber
    );
    if (dup) {
      return {
        error: duplicateAwardMessage(dup, pointsReading.value),
      };
    }
  }

  const { data: existing, error: fetchError } = await fetchAllRows((a, b) =>
    supabaseAdmin
      .from("cc_genblu_registrations")
      .select("id, customer_name, points_accrued")
      .eq("branch", input.branch)
      .order("id")
      .range(a, b),
  );
  if (fetchError) return { error: fetchError.message };
  const match = (existing ?? []).find((r) => normalizeName(r.customer_name) === normalizeName(customerName));

  if (match) {
    // A "Points Accrued" award screenshot adds to the running total (proof
    // of one award, not a snapshot of the whole balance) — repeat uploads
    // of that kind shouldn't lose earlier visits' points. A home-screen
    // "My Reward Points" screenshot is the opposite: it's already the
    // customer's whole current balance, straight from the app, so it
    // replaces whatever's on file instead of stacking on top of it — the
    // right way to sync to a customer who already had points before this
    // dashboard existed. If nothing could be read, the total is left as
    // it was rather than being reset to null.
    const newTotal = applyPointsReading(match.points_accrued, pointsReading);
    const update: Record<string, unknown> = { screenshot_path: path, screenshot_hash: hash, points_accrued: newTotal };
    // Only touches the remark when this upload actually needed one — never
    // clears a remark left over from an earlier mismatch just because this
    // particular screenshot's name happened to match fine.
    if (input.nameMismatchRemark?.trim()) update.name_mismatch_remark = input.nameMismatchRemark.trim();
    const { error } = await supabaseAdmin.from("cc_genblu_registrations").update(update).eq("id", match.id);
    if (error) return { error: error.message };
  } else {
    const { error } = await supabaseAdmin.from("cc_genblu_registrations").insert({
      branch: input.branch,
      salesperson_name: user.name,
      salesperson_code: initialsFromName(user.name),
      customer_name: customerName,
      customer_plate_no: input.customerPlateNo.trim(),
      screenshot_path: path,
      screenshot_hash: hash,
      points_accrued: applyPointsReading(null, pointsReading),
      source: input.hasJobsheet ? "has_jobsheet" : "new_customer",
      name_mismatch_remark: input.nameMismatchRemark?.trim() || null,
    });
    if (error) return { error: error.message };
  }

  // Same screenshot proves an actual award event, not just a Tracker
  // update — mirror it into Point Allocation too, so the two views tally.
  if (pointsReading && !pointsReading.isBalance) {
    await logTrackerAwardAsTransaction({
      branch: input.branch,
      customerName: analysis?.screenshotCustomerName ?? customerName,
      screenshotPath: path,
      screenshotHash: hash,
      points: pointsReading.value,
      uploadedBy: user.name,
      membershipNumber: analysis?.membershipNumber,
      productCategory: analysis?.productCategory,
      transactionDate: analysis?.transactionDate,
      transactionTime: analysis?.transactionTime,
      serviceCoupon: input.serviceCoupon,
    });
  }

  await logActivity(user, "Uploaded GenBlu screenshot", `${customerName} (${input.branch})`);
  revalidatePath("/genblu");
  return { updated: true };
}

// The public, no-login /genblu-signup page (and the two server actions
// that backed it, scanPublicGenbluScreenshotForNameAction and
// submitPublicGenbluRegistrationAction) was retired once the Sales
// Dashboard took over collecting new GenBlu registrations directly and
// forwarding them here — see app/api/genblu-intake. New registrations
// from a salesperson now always arrive that way instead.

const TRANSACTIONS_BUCKET = "genblu-screenshots";

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

// "28 Aug 26" / "28 August 2026" -> "2026-08-28". The naive version of this
// (first "number word number" match anywhere) can accidentally grab the
// phone's own status bar — "12:04" + a misread signal-strength icon + a
// battery "85 %" reads as "04 tall 85", which shape-matches just fine
// until the middle token is checked against real month names. So every
// candidate match is validated in order and the first one with an actual
// month name wins, instead of trusting whichever comes first in the text.
// The weaker backup OCR engines sometimes misread a leading zero as a
// letter, or add a stray one: "05 Dec 2026" comes back as "O05 Dec 2026"
// or "O5 Dec 2026". The day token therefore allows O/o/D/Q (read as 0),
// and a 3-character day keeps only its last two digits.
function dayFromToken(token: string): number | null {
  let digits = token.replace(/[OoDQ]/g, "0");
  if (!/^\d{1,3}$/.test(digits)) return null;
  if (digits.length === 3) {
    if (digits[0] !== "0") return null;
    digits = digits.slice(1);
  }
  const day = Number(digits);
  return day >= 1 && day <= 31 ? day : null;
}

function findDateMatch(text: string): RegExpMatchArray | null {
  for (const match of text.matchAll(/\b([\dOoDQ]{1,3})\s*([A-Za-z]{3,9})\s*(\d{2,4})\b/g)) {
    const month = MONTHS[match[2].slice(0, 3).toLowerCase()];
    if (month && dayFromToken(match[1]) !== null) return match;
  }
  return null;
}

function extractTransactionDate(text: string): string | null {
  const match = findDateMatch(text);
  if (!match) return null;
  const day = dayFromToken(match[1])!;
  const month = MONTHS[match[2].slice(0, 3).toLowerCase()];
  let year = Number(match[3]);
  if (year < 100) year += 2000;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// The transaction time sits right next to the (validated) date — searching
// from there onward, not the whole text, is what keeps this from grabbing
// the phone's own status-bar clock at the very top of the screenshot.
// The screen prints 12-hour time with an AM/PM suffix ("01:32 PM") — the
// old version only captured the "01:32" and silently dropped the suffix,
// which reads as 1:32 in the morning instead of the afternoon it actually
// was. Stored as 24-hour from here on, so there's no AM/PM to lose later.
function extractTransactionTime(text: string): string | null {
  const dateMatch = findDateMatch(text);
  if (!dateMatch || dateMatch.index === undefined) return null;
  const after = text.slice(dateMatch.index + dateMatch[0].length, dateMatch.index + dateMatch[0].length + 30);
  const timeMatch = after.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (!timeMatch) return null;
  let hour = Number(timeMatch[1]);
  const minute = timeMatch[2];
  const meridiem = timeMatch[3]?.toUpperCase();
  if (meridiem === "PM" && hour !== 12) hour += 12;
  if (meridiem === "AM" && hour === 12) hour = 0;
  return `${String(hour).padStart(2, "0")}:${minute}`;
}

// Two different GenBlu screens land here: the instant confirmation right
// after a counter transaction (name is the large header text above
// "Membership number", no label of its own), and the "Transaction Details"
// history screen (name follows an "Awarded to" label, with the membership
// number in parentheses right after it instead of its own line). Each
// extractor below tries the labeled "Awarded to" form first, since it's
// unambiguous, then falls back to the position-based header guess.
function extractTransactionCustomerName(text: string): string {
  const awardedIdx = text.search(/awarded\s*to/i);
  if (awardedIdx !== -1) {
    const after = text.slice(awardedIdx).replace(/awarded\s*to/i, "");
    // One "Transaction Details" layout: name directly followed by "(memberNo)"
    // on the same line.
    const inlineMatch = after.match(/^\s*([A-Za-z][A-Za-z .'/@-]{3,}?)\s*\(/);
    if (inlineMatch) return inlineMatch[1].trim();
    // A second "Transaction Details" layout: name sits on its own line right
    // after "Awarded to", with no parenthesis — the member number instead
    // shows up much further down under a separate "Card used by member"
    // label. Falling through to the length-based guess below picked up
    // whatever nearby line happened to be longest (e.g. "Points deducted on
    // sale of Service"), not the actual name — anchoring on the very next
    // line after "Awarded to" is far more reliable than guessing by length.
    const nextLine = after
      .split("\n")
      .map((l) => l.trim())
      .find((l) => /^[A-Za-z][A-Za-z .'/@-]{3,}$/.test(l));
    if (nextLine) return nextLine;
  }

  const membershipIdx = text.search(/membership\s*number/i);
  const head = membershipIdx > 0 ? text.slice(0, membershipIdx) : text;
  const candidates = head
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[A-Za-z][A-Za-z .'/@-]{3,}$/.test(l));
  if (candidates.length === 0) return "";
  return candidates.reduce((a, b) => (b.length > a.length ? b : a), "");
}

function extractMembershipNumber(text: string): string | null {
  const labeled = text.match(/membership\s*number\D{0,15}(\d[\d-]{4,20})/i);
  if (labeled) return labeled[1];
  // Transaction Details screen: the number sits in parentheses right after
  // the "Awarded to" name instead of its own labeled line.
  const parenMatch = text.match(/awarded\s*to[\s\S]{0,60}?\(\s*(\d[\d-]{4,20})\s*\)/i);
  if (parenMatch) return parenMatch[1];
  // A second Transaction Details layout has no parenthesis at all — the
  // member number is further down under its own "Card used by member" line.
  const cardUsedMatch = text.match(/card\s*used\s*by\s*member\D{0,20}(\d[\d-]{4,20})/i);
  return cardUsedMatch ? cardUsedMatch[1] : null;
}

function extractProductCategory(text: string): string | null {
  const labeled = text.match(/product\s*category\W{0,15}([A-Za-z]{2,20})/i);
  if (labeled) return labeled[1].toUpperCase();
  // Transaction Details screen calls the same thing "Spent categories".
  const spent = text.match(/spent\s*categor(?:y|ies)\W{0,15}([A-Za-z]{2,20})/i);
  return spent ? spent[1].toUpperCase() : null;
}

// The newer GenBlu app's "Transaction details" page shows no points number,
// only "Sales RM 95.0". Points are always the RM amount rounded down (checked
// on all 885 service awards in the Oct–Nov 2026 export), so read it from that.
function extractPointsFromSales(text: string): number | null {
  const m = text.match(/\bSales\b[^\dR]{0,15}RM\s*([\d,]+(?:\.\d+)?)/i);
  if (!m) return null;
  const n = Math.floor(Number(m[1].replace(/,/g, "")));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function extractTransactionPoints(text: string): number | null {
  const match = text.match(/points[^\d]{0,20}(\d[\d,]{0,6})/i);
  if (!match) return null;
  const num = Number(match[1].replace(/,/g, ""));
  // "Points deducted" on this screen means deducted from the store's own
  // allocation budget and given to the customer, not taken away from
  // them — Point Allocation tracks points given out, always positive,
  // regardless of which of the app's screens/wording produced the photo.
  return Number.isNaN(num) ? null : num;
}

type TransactionRow = {
  id: string;
  branch: Branch;
  customer_name: string;
  membership_number: string | null;
  product_category: string | null;
  points: number;
  transaction_date: string | null;
  transaction_time: string | null;
  service_coupon: boolean;
  screenshot_path: string | null;
  uploaded_by: string | null;
  created_at: string;
};

function toTransaction(r: TransactionRow): GenbluTransaction {
  return {
    id: r.id,
    branch: r.branch,
    customerName: r.customer_name,
    membershipNumber: r.membership_number,
    productCategory: r.product_category,
    points: r.points,
    transactionDate: r.transaction_date,
    transactionTime: r.transaction_time,
    serviceCoupon: r.service_coupon,
    screenshotPath: r.screenshot_path,
    uploadedBy: r.uploaded_by,
    createdAt: r.created_at,
  };
}

// Every field here is read straight off the screenshot — the phone form
// has no manual inputs for these, by design (photo evidence, not typed
// numbers someone could fat-finger or fudge). Branch is the one exception,
// since it never appears on the GenBlu app screen itself.
//
// Deliberately independent of the Tracker (cc_genblu_registrations) —
// auto-linking the two used to also silently create a near-empty Tracker
// entry (no plate number) whenever a transaction's name didn't match an
// existing one, which was especially confusing for a points *deduction*.
// Point Allocation is just this log; GenBlu Register is its own separate
// step from the Tracker tab.
export async function addGenbluTransactionAction(input: {
  branch: Branch;
  screenshot: File;
  serviceCoupon: boolean;
  // Set once staff confirm "yes, upload it anyway" past a duplicate-photo
  // warning — see findDuplicateScreenshot.
  confirmDuplicate?: boolean;
}): Promise<
  | { error: string; rawText?: string }
  | { warning: string }
  | { transaction: GenbluTransaction; rawText: string; trackerUpdated: boolean }
> {
  const user = await requireApproved();
  assertCanEditBranch(user, input.branch);
  if (input.screenshot.size === 0) return { error: "Pick a screenshot to upload." };

  const buffer = Buffer.from(await input.screenshot.arrayBuffer());
  const hash = hashScreenshotBuffer(buffer);
  // Same screenshot = same award. Blocked outright (Dec 2026): staff kept
  // pressing "upload anyway" and the points got counted 2-3 times.
  const duplicate = await findDuplicateScreenshot(input.branch, hash);
  if (duplicate) return { error: duplicateScreenshotMessage(duplicate) };
  const base64 = buffer.toString("base64");
  let text = "";
  try {
    text = await extractTextFromImage(base64);
  } catch {
    return { error: "Couldn't read the screenshot — please try again with a clearer photo." };
  }

  let customerName = extractTransactionCustomerName(text);
  let points = extractTransactionPoints(text) ?? extractPointsFromSales(text);
  let membershipNumber = extractMembershipNumber(text);
  let productCategory = extractProductCategory(text);
  let transactionDate = extractTransactionDate(text);
  let transactionTime = extractTransactionTime(text);

  // The regex extractors above only know the specific GenBlu screens
  // they've been taught — when they can't find a name and points together,
  // fall back to asking an LLM to read the same fields off whatever screen
  // this actually is, so an unfamiliar layout doesn't just fail outright.
  if (!customerName || points === null) {
    const aiResult = await extractGenbluEventWithAi(text).catch(() => null);
    if (aiResult) {
      customerName = aiResult.customerName;
      points = aiResult.points;
      membershipNumber = membershipNumber ?? aiResult.membershipNumber;
      productCategory = productCategory ?? aiResult.productCategory;
      transactionDate = transactionDate ?? aiResult.transactionDate;
      transactionTime = transactionTime ?? aiResult.transactionTime;
    }
  }

  if (!customerName || points === null) {
    return {
      error: "Couldn't read the customer name and points off that screenshot — please try again with a clearer, uncropped photo of the full screen.",
      rawText: text,
    };
  }

  // Same real award logged a second time (a re-photograph or a re-select
  // from the gallery — a different file, so the exact-hash check above
  // doesn't catch it) — see findDuplicateAward.
  // Same award (name + points + the date/time the GenBlu app printed) is
  // blocked outright, no "upload anyway" — see the hash check above.
  const dup = await findDuplicateAward(input.branch, customerName, points, transactionDate, transactionTime, membershipNumber);
  if (dup) return { error: duplicateAwardMessage(dup, points) };
  if (!input.confirmDuplicate) {
    const repeat = await findSameNameSamePoints(input.branch, customerName, points);
    if (repeat) {
      const times = repeat.count === 1 ? "once" : `${repeat.count} times`;
      return {
        warning: `${repeat.customerName} already has ${points} points logged ${times} before (last on ${repeat.lastDate}). Same name and same points again — is this really a new award? Upload anyway?`,
      };
    }
  }

  const stored = await screenshotForStorage(buffer, input.screenshot, input.branch, "txn-");
  const path = stored.path;
  const { error: uploadError } = await supabaseAdmin.storage.from(TRANSACTIONS_BUCKET).upload(path, stored.body, {
    contentType: stored.contentType,
  });
  if (uploadError) return { error: `Couldn't upload the screenshot: ${uploadError.message}` };

  const { data, error } = await supabaseAdmin
    .from("cc_genblu_transactions")
    .insert({
      branch: input.branch,
      customer_name: customerName,
      membership_number: membershipNumber,
      product_category: productCategory,
      points,
      transaction_date: transactionDate,
      transaction_time: transactionTime,
      service_coupon: input.serviceCoupon,
      screenshot_path: path,
      screenshot_hash: hash,
      uploaded_by: user.name,
    })
    .select("*")
    .single();
  if (error) return { error: error.message };

  // Only updates an existing Tracker entry when the name matches one —
  // never creates a new one, so an unregistered customer's award/deduction
  // still logs here without leaving a stray, mostly-empty Tracker card.
  const matchedReg = await findMatchingRegistration(input.branch, customerName, membershipNumber);
  if (matchedReg && !isSignupAwardAlreadyCounted(matchedReg, points, transactionDate)) {
    await supabaseAdmin
      .from("cc_genblu_registrations")
      .update({ points_accrued: Math.max(0, (matchedReg.points_accrued ?? 0) + points) })
      .eq("id", matchedReg.id);
  }

  await logActivity(
    user,
    "Logged GenBlu point allocation",
    `${customerName} — ${points} pts (${input.branch})${matchedReg ? ", Tracker updated" : ""}`
  );
  revalidatePath("/genblu");
  return { transaction: toTransaction(data as TransactionRow), rawText: text, trackerUpdated: !!matchedReg };
}

export async function getGenbluTransactions(branch: Branch): Promise<GenbluTransaction[]> {
  await requireApproved();
  const { data, error } = await fetchAllRows((a, b) =>
    supabaseAdmin
      .from("cc_genblu_transactions")
      .select("*")
      .eq("branch", branch)
      .order("created_at", { ascending: false })
      .order("id")
      .range(a, b),
  );
  if (error) throw new Error(error.message);
  return (data as TransactionRow[]).map(toTransaction);
}

export async function getAllBranchesGenbluTransactions(): Promise<GenbluTransaction[]> {
  const perBranch = await Promise.all(BRANCHES.map(({ value }) => getGenbluTransactions(value)));
  return perBranch.flat().sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

export async function deleteGenbluTransactionAction(id: string, branch: Branch): Promise<void> {
  const user = await requireApproved();
  assertCanEditBranch(user, branch);
  const { data: txn } = await supabaseAdmin.from("cc_genblu_transactions").select("customer_name, points, transaction_date, membership_number").eq("id", id).single();
  const { error } = await supabaseAdmin.from("cc_genblu_transactions").delete().eq("id", id);
  if (error) throw new Error(error.message);

  // Mirrors the update that logging this allocation made — same
  // by-name lookup, so deleting a mistaken entry doesn't leave the
  // Tracker total overstated (or understated, for a deduction).
  if (txn) {
    const matchedReg = await findMatchingRegistration(branch, txn.customer_name, txn.membership_number);
    if (matchedReg && !isSignupAwardAlreadyCounted(matchedReg, txn.points, txn.transaction_date)) {
      await supabaseAdmin
        .from("cc_genblu_registrations")
        .update({ points_accrued: Math.max(0, (matchedReg.points_accrued ?? 0) - txn.points) })
        .eq("id", matchedReg.id);
    }
  }

  await logActivity(user, "Deleted GenBlu point allocation", `${txn?.customer_name ?? id} — ${txn?.points ?? ""} pts (${branch})`);
  revalidatePath("/genblu");
}

export type GenbluMonthlySummaryRow = { branch: Branch | "unknown"; label: string; counts: number; points: number };

// Matches the admin's own spreadsheet "Finding" table: how many awards and
// how many total points were given this month, split by branch.
// Exactly 100 points is a salesman's new-bike award, not a service point
// allocation (owner's rule, Nov 2026) — left out of this table so it tallies
// with the spreadsheet's point-allocation tab, and counted separately.

export async function getGenbluMonthlySummary(
  year: number,
  month: number
): Promise<{
  rows: GenbluMonthlySummaryRow[];
  total: GenbluMonthlySummaryRow;
  newBike: { counts: number; points: number };
  review: GenbluReview;
}> {
  await requireApproved();
  const prefix = `${year}-${String(month).padStart(2, "0")}`;
  const nextPrefix = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
  const [{ data, error }, { data: regData, error: regError }] = await Promise.all([
    fetchAllRows((a, b) =>
      supabaseAdmin
        .from("cc_genblu_transactions")
        .select("branch, points, transaction_date, customer_name, service_coupon")
        .gte("transaction_date", `${prefix}-01`)
        .lt("transaction_date", `${nextPrefix}-01`)
        .order("id")
        .range(a, b),
    ),
    // Sign-ups made this month, Malaysia time — for the Monthly GenBlu Review.
    fetchAllRows((a, b) =>
      supabaseAdmin
        .from("cc_genblu_registrations")
        .select("branch, customer_name, points_accrued, external_source_id")
        .eq("source", "new_customer")
        .gte("created_at", `${prefix}-01T00:00:00+08:00`)
        .lt("created_at", `${nextPrefix}-01T00:00:00+08:00`)
        .order("id")
        .range(a, b),
    ),
  ]);
  if (error) throw new Error(error.message);
  if (regError) throw new Error(regError.message);

  const byBranch = new Map<Branch, { counts: number; points: number }>();
  for (const b of BRANCHES) byBranch.set(b.value, { counts: 0, points: 0 });
  const total = { counts: 0, points: 0 };
  const newBike = { counts: 0, points: 0 };
  for (const row of data ?? []) {
    if (isNewBikeAward(row.points, row.transaction_date)) {
      newBike.counts += 1;
      newBike.points += Number(row.points);
      continue;
    }
    const entry = byBranch.get(row.branch as Branch);
    if (entry) {
      entry.counts += 1;
      entry.points += Number(row.points);
    }
    total.counts += 1;
    total.points += Number(row.points);
  }

  const rows: GenbluMonthlySummaryRow[] = BRANCHES.map((b) => ({
    branch: b.value,
    label: b.label,
    counts: byBranch.get(b.value)!.counts,
    points: byBranch.get(b.value)!.points,
  }));
  const review = buildGenbluReview(
    (regData ?? []).map((r) => ({
      branch: r.branch,
      customerName: r.customer_name,
      pointsAccrued: r.points_accrued,
      fromSalesman: !!r.external_source_id,
    })),
    (data ?? [])
      .filter((t) => !isNewBikeAward(t.points, t.transaction_date))
      .map((t) => ({ branch: t.branch, customerName: t.customer_name, points: Number(t.points), serviceCoupon: !!t.service_coupon })),
  );
  return { rows, total: { branch: "unknown", label: "Total", counts: total.counts, points: total.points }, newBike, review };
}
