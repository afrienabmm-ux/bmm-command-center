import type { Role } from "./current-user";

export const PAGE_DEFS = [
  { key: "dashboard", label: "Dashboard", href: "/" },
  { key: "walk-in", label: "Jobsheet", href: "/repairs/walk-in" },
  { key: "quotation", label: "Quotation", href: "/quotation" },
  { key: "sales-performance", label: "Sales Performance", href: "/sales-performance" },
  { key: "genblu", label: "GenBlu Tracker", href: "/genblu" },
  { key: "warranty-claims", label: "Claims", href: "/warranty-claims" },
  { key: "mechanics", label: "Mechanics", href: "/mechanics" },
  { key: "catalog", label: "Catalog", href: "/catalog" },
  { key: "packages", label: "Services Combo", href: "/packages" },
  { key: "customers", label: "Services Card", href: "/customers" },
  { key: "reports", label: "Reports", href: "/reports" },
  { key: "bookings", label: "Bookings", href: "/bookings" },
] as const;

export type PageKey = (typeof PAGE_DEFS)[number]["key"];

export const ALL_PAGE_KEYS: PageKey[] = PAGE_DEFS.map((p) => p.key);

// Every approved person sees every page — access is controlled by branch
// scope (Branch PIC vs Management/Administrator), not by per-page
// permissions. Mechanic, Front Desk, and Sales Advisor are the exceptions:
// narrow, fixed access levels. Mechanic only ever scans/saves jobsheets —
// no GenBlu, that's not their task. Front Desk's real job is ticking
// stamps on the Services Card page; it can also fully add/edit Jobsheet
// and GenBlu (see WalkInClient's canEdit prop, always true today). Sales
// Advisor's only task is registering GenBlu customers — no jobsheet, no
// services card, no Reports, nothing else — just the one GenBlu upload
// link. Front Desk also gets Reports, but cut down to just the report
// types their own work touches — see SCOPED_REPORT_SLUGS below.
export function resolveAllowedPages(role: Role | null): PageKey[] {
  if (!role) return [];
  if (role === "Mechanic") return ["walk-in"];
  if (role === "Front Desk") return ["customers", "walk-in", "quotation", "genblu", "reports", "bookings"];
  if (role === "Sales Advisor") return ["genblu"];
  return ALL_PAGE_KEYS;
}

// Some narrow roles get a cut-down Reports page (just the report types
// their own work touches) instead of the full admin list everyone else
// gets — used by both reports/page.tsx (which cards to show) and
// reports/[type]/page.tsx (blocking a disallowed type by direct URL, not
// just hiding its card). A role with no entry here gets the full list —
// Front Desk gets every report too now, same as Management/Branch PIC;
// Sales Advisor has no entry at all since it has no Reports access.
export const SCOPED_REPORT_SLUGS: Partial<Record<Role, string[]>> = {};
