import type { GenbluReview, ReviewColumn } from "@/lib/genblu-review";

// Monthly GenBlu Review for Jason's monthly review (owner's request, Dec
// 2026): new bike / service customers split into newly registered and
// existing members, per branch, plus first-service coupon use. Each cell is
// uploads · points. Built from the month's sign-ups and Point Allocation
// uploads, never typed in by hand — see lib/genblu-review.ts for the rules.
const COLUMNS: { key: ReviewColumn; label: string }[] = [
  { key: "kapar", label: "HQ" },
  { key: "puncak_alam", label: "PA" },
  { key: "setia_alam", label: "ST" },
  { key: "total", label: "Total" },
];

export default function GenbluMonthlySummary({ summary }: { summary: { review: GenbluReview } }) {
  return (
    <div>
      <p className="text-sm font-medium text-neutral-800 mb-1">Monthly GenBlu Review</p>
      <p className="text-xs text-neutral-500 mb-3">Each box: uploads · points (new bike: sign-ups · points)</p>
      <div className="bg-white border border-neutral-200 rounded-xl overflow-x-auto max-w-3xl">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-neutral-50 text-left text-xs font-medium text-neutral-500 uppercase tracking-wide">
              <th className="px-4 py-2.5"></th>
              {COLUMNS.map((c) => (
                <th key={c.key} className="px-4 py-2.5 text-center">
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {summary.review.rows.map((r) => {
              const isTotal = r.key === "total";
              const isCoupon = r.key === "coupon";
              return (
                <tr
                  key={r.key}
                  className={`border-t ${isTotal ? "border-neutral-200 bg-neutral-50 font-semibold text-neutral-900" : "border-neutral-100 text-neutral-700"} ${
                    isCoupon ? "border-t-2 border-neutral-200" : ""
                  }`}
                >
                  <td className="px-4 py-2.5 whitespace-nowrap">{r.label}</td>
                  {COLUMNS.map((c) => (
                    <td key={c.key} className={`px-4 py-2.5 text-center whitespace-nowrap ${c.key === "total" ? "font-semibold" : ""}`}>
                      {r.cells[c.key].customers} · {r.cells[c.key].points.toLocaleString()}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-neutral-500 max-w-3xl">
        New bike = salesman sign-ups (100 pts each); existing member = already had GenBlu points. Service newly registered = signed up on
        the spot by admin. Service coupon = uploads where staff ticked "Redeemed via Service Coupon"; already inside the service rows.
      </p>
    </div>
  );
}
