// Monthly GenBlu Review for Jason (owner's request, Dec 2026): one table
// per branch splitting the month into new bike / service customers and
// newly registered / existing members, plus first-service coupon use.
// Plain counting only (no database calls), so it can be checked on its own;
// getGenbluMonthlySummary in genblu-actions.ts feeds it the month's rows.
import { namesLikelyMatch, normalizeName, expandNameConnectors } from "./name-matching";

export type ReviewReg = { branch: string; customerName: string; pointsAccrued: number | null; fromSalesman: boolean };
export type ReviewTxn = { branch: string; customerName: string; points: number; serviceCoupon: boolean };

export type ReviewColumn = "kapar" | "puncak_alam" | "setia_alam" | "total";
export type ReviewCell = { customers: number; points: number };
export type ReviewRowKey = "bikeNew" | "bikeExisting" | "serviceNew" | "serviceExisting" | "total" | "coupon";
export type GenbluReview = { rows: { key: ReviewRowKey; label: string; cells: Record<ReviewColumn, ReviewCell> }[] };

const BRANCH_COLUMNS: ReviewColumn[] = ["kapar", "puncak_alam", "setia_alam"];

// Each salesman sign-up earns the 100-point new-bike award.
const NEW_BIKE_AWARD = 100;

// A brand-new member's screenshot shows 0 points, or 100 with the sign-up
// bonus. Any other figure means they already had GenBlu points before.
function isNewMember(pointsAccrued: number | null): boolean {
  return pointsAccrued === null || pointsAccrued === 0 || pointsAccrued === NEW_BIKE_AWARD;
}

function nameKey(branch: string, name: string): string {
  return `${branch}|${normalizeName(expandNameConnectors(name))}`;
}

// Counts one customer once per branch, however many uploads they have.
class Tally {
  private names = new Map<ReviewColumn, Set<string>>();
  private pts = new Map<ReviewColumn, number>();
  add(branch: string, name: string, points: number, countCustomer = true) {
    const cols: ReviewColumn[] = BRANCH_COLUMNS.includes(branch as ReviewColumn) ? [branch as ReviewColumn, "total"] : ["total"];
    for (const c of cols) {
      if (countCustomer) {
        if (!this.names.has(c)) this.names.set(c, new Set());
        this.names.get(c)!.add(nameKey(branch, name));
      }
      this.pts.set(c, (this.pts.get(c) ?? 0) + points);
    }
  }
  cells(): Record<ReviewColumn, ReviewCell> {
    const out = {} as Record<ReviewColumn, ReviewCell>;
    for (const c of [...BRANCH_COLUMNS, "total" as const]) out[c] = { customers: this.names.get(c)?.size ?? 0, points: this.pts.get(c) ?? 0 };
    return out;
  }
}

export function buildGenbluReview(regs: ReviewReg[], txns: ReviewTxn[]): GenbluReview {
  const bikeNew = new Tally();
  const bikeExisting = new Tally();
  const serviceNew = new Tally();
  const serviceExisting = new Tally();
  const coupon = new Tally();

  for (const r of regs.filter((r) => r.fromSalesman)) {
    (isNewMember(r.pointsAccrued) ? bikeNew : bikeExisting).add(r.branch, r.customerName, NEW_BIKE_AWARD);
  }

  // Admin on-the-spot sign-ups this month: counted even with no upload yet.
  const adminRegs = regs.filter((r) => !r.fromSalesman);
  for (const r of adminRegs) serviceNew.add(r.branch, r.customerName, 0);

  for (const t of txns) {
    const reg = adminRegs.find((r) => r.branch === t.branch && namesLikelyMatch(r.customerName, t.customerName));
    if (reg) serviceNew.add(reg.branch, reg.customerName, t.points);
    else serviceExisting.add(t.branch, t.customerName, t.points);
    if (t.serviceCoupon) coupon.add(t.branch, t.customerName, t.points);
  }

  const parts = [bikeNew, bikeExisting, serviceNew, serviceExisting].map((t) => t.cells());
  const total = {} as Record<ReviewColumn, ReviewCell>;
  for (const c of [...BRANCH_COLUMNS, "total" as const]) {
    total[c] = parts.reduce((s, p) => ({ customers: s.customers + p[c].customers, points: s.points + p[c].points }), { customers: 0, points: 0 });
  }

  return {
    rows: [
      { key: "bikeNew", label: "New bike – newly registered", cells: parts[0] },
      { key: "bikeExisting", label: "New bike – existing member", cells: parts[1] },
      { key: "serviceNew", label: "Service – newly registered", cells: parts[2] },
      { key: "serviceExisting", label: "Service – existing member", cells: parts[3] },
      { key: "total", label: "Total", cells: total },
      { key: "coupon", label: "Service coupon used (ticked by staff)", cells: coupon.cells() },
    ],
  };
}
