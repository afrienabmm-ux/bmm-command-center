import { namesLikelyMatch } from "./name-matching";

// Membership numbers come in different shapes ("568-1574-761", "225377035970"),
// so only the digits are compared. Unknown on either side = can't tell.
export function sameMembership(a: string | null | undefined, b: string | null | undefined): boolean | null {
  const da = String(a ?? "").replace(/\D/g, "");
  const db = String(b ?? "").replace(/\D/g, "");
  if (!da || !db) return null;
  return da === db;
}

// A stored award (same points, date and time already matched) is the same
// award as the new upload when the GenBlu membership number matches — the
// most reliable sign, since OCR sometimes misreads names. With no number on
// one side, the names have to match instead.
export function isSameAward(
  stored: { customer_name: string; membership_number: string | null },
  upload: { customerName: string; membershipNumber?: string | null }
): boolean {
  const byNumber = sameMembership(stored.membership_number, upload.membershipNumber);
  if (byNumber !== null) return byNumber;
  return namesLikelyMatch(stored.customer_name, upload.customerName);
}
