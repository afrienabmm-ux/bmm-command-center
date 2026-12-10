# GenBlu Monthly Review Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Show Jason one monthly table per branch: new bike / service × newly registered / existing member, plus first-service coupon use, with customers and points.

**Architecture:** A pure function `buildGenbluReview` in `lib/genblu-review.ts` does the counting. `getGenbluMonthlySummary` (lib/genblu-actions.ts) also fetches the month's registrations and transactions, and returns `review` next to its old fields, so `/reports` keeps working. `GenbluMonthlySummary.tsx` renders the review table in place of the old one. `page.tsx` is not touched (another window has uncommitted work in it).

**Tech Stack:** Next.js server components, Supabase, TypeScript.

**Spec (approved in chat 2026-12-10):**
- New bike = Sales Dashboard salesman sign-ups (`cc_genblu_registrations`, source `new_customer`, `external_source_id` set) created in the month (Malaysia time). Newly registered = points_accrued null, 0 or 100. Existing = any other figure. Points = 100 per sign-up.
- Service newly registered = admin on-the-spot sign-ups (source `new_customer`, no `external_source_id`) created in the month. Points = that month's allocation uploads whose name matches them (`namesLikelyMatch`, same branch).
- Service existing = every other allocation upload that month (`isNewBikeAward` excluded). Customers = distinct names.
- Coupon = allocation uploads with `service_coupon` true: customers and points (already inside the service rows; shown as its own line).
- Per branch HQ / PA / ST + Total.

## Global Constraints
- Do not commit `app/(app)/genblu/page.tsx` or `GenbluTransactionsList.tsx` (another window's changes).
- Plain-language labels; customers · points in each cell.

## Review Focus
- An upload whose branch is not one of the three: counted in Total only.
- An admin sign-up with no upload that month: counts 1 customer, 0 points.
- The same customer uploaded twice in a month: 1 customer, both uploads' points.

### Task 1: Counting function
**Files:** Create `lib/genblu-review.ts`

**Interfaces:** Produces `buildGenbluReview(regs: ReviewReg[], txns: ReviewTxn[]): GenbluReview`, where
`ReviewReg = { branch: string; customerName: string; pointsAccrued: number | null; fromSalesman: boolean }`,
`ReviewTxn = { branch: string; customerName: string; points: number; serviceCoupon: boolean }`,
`GenbluReview = { rows: { key: "bikeNew"|"bikeExisting"|"serviceNew"|"serviceExisting"|"total"|"coupon"; label: string; cells: Record<"kapar"|"puncak_alam"|"setia_alam"|"total", { customers: number; points: number }> }[] }`.

- [ ] Write a throwaway tsx check with the three Review Focus cases plus one of each row; run it and see it fail.
- [ ] Implement; run the check and see it pass.

### Task 2: Fetch + table
**Files:** Modify `lib/genblu-actions.ts` (`getGenbluMonthlySummary`), `app/(app)/genblu/GenbluMonthlySummary.tsx`.
- [ ] `getGenbluMonthlySummary` returns `review` too (registrations by created_at in the Malaysia month, transactions with customer_name and service_coupon).
- [ ] The table renders the rows × HQ / PA / ST / Total, with "customers · points" cells.
- [ ] `npx tsc --noEmit` is clean for these files. Check November numbers against the database by hand, check the page in the browser, then commit only these files and push.
