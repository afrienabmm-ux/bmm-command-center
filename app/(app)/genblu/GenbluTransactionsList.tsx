"use client";

import { Fragment, useEffect, useRef, useState, useTransition } from "react";
import { Download, Trash2, Check, X as XIcon } from "lucide-react";
import { deleteGenbluTransactionAction, getScreenshotUrls } from "@/lib/genblu-actions";
import { branchLabel } from "@/lib/branch";
import { formatDate, toCsv } from "@/lib/format";
import type { GenbluTransaction } from "@/lib/types";
import ModalPortal from "@/components/ModalPortal";

// The screenshot link is fetched when a row is opened, not with the page.
type TransactionWithUrl = GenbluTransaction;

// Same column order as the admin's own spreadsheet (No, Transaction Date,
// Time, Points, Categories, Remark, Customer Name, Service Coupon, Branch)
// — Remark isn't captured from the screenshot, so it exports blank rather
// than being dropped, to keep the layout identical. Service Coupon is the
// one field admin ticks by hand on the upload form.
const HEADERS = ["No", "Transaction Date", "Time", "Points", "Categories", "Remark", "Customer Name", "Service Coupon", "Branch"];

export default function GenbluTransactionsList({
  transactions: unsorted,
  showBranch,
  title = "Point Allocation Transactions",
  exportFile = "bmm-genblu-point-allocation.csv",
  highlightId,
}: {
  transactions: TransactionWithUrl[];
  showBranch: boolean;
  title?: string;
  exportFile?: string;
  // Opened from a BMM Monitor alert — scroll to this row and mark it in yellow.
  highlightId?: string;
}) {
  // Latest day first; within a day, earliest time first (owner's request).
  const transactions = [...unsorted].sort((a, b) => {
    const d = (b.transactionDate ?? "").localeCompare(a.transactionDate ?? "");
    return d !== 0 ? d : (a.transactionTime ?? "99:99").localeCompare(b.transactionTime ?? "99:99");
  });
  // One header row per day with that day's count and points.
  const dayTotals = new Map<string, { counts: number; points: number }>();
  for (const t of transactions) {
    const k = t.transactionDate ?? "";
    const e = dayTotals.get(k) ?? { counts: 0, points: 0 };
    e.counts += 1;
    e.points += Number(t.points);
    dayTotals.set(k, e);
  }
  const [deleting, setDeleting] = useState<GenbluTransaction | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const highlightRef = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (!highlightId || !highlightRef.current) return;
    highlightRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [highlightId]);

  function handleExport() {
    const rows = transactions.map((t, i) => [
      i + 1,
      t.transactionDate ? formatDate(t.transactionDate) : "",
      t.transactionTime ?? "",
      t.points,
      t.productCategory ?? "",
      "",
      t.customerName,
      t.serviceCoupon ? "Yes" : "No",
      branchLabel(t.branch),
    ]);
    const csv = toCsv(HEADERS, rows);
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = exportFile;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleDelete() {
    if (!deleting) return;
    startTransition(async () => {
      await deleteGenbluTransactionAction(deleting.id, deleting.branch);
      setDeleting(null);
    });
  }

  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <p className="text-sm font-medium text-neutral-800">{title} ({transactions.length})</p>
        <button
          onClick={handleExport}
          disabled={transactions.length === 0}
          className="flex items-center gap-1.5 bg-neutral-100 hover:bg-neutral-200 disabled:opacity-50 text-neutral-800 text-sm font-medium px-3.5 py-2 rounded-lg transition-colors"
        >
          <Download size={14} /> Export to Report
        </button>
      </div>
      <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-neutral-50 text-left text-xs font-medium text-neutral-500 uppercase tracking-wide">
                <th className="px-4 py-2.5">No</th>
                <th className="px-4 py-2.5">Transaction Date</th>
                <th className="px-4 py-2.5">Time</th>
                <th className="px-4 py-2.5 text-center">Points</th>
                <th className="px-4 py-2.5">Category</th>
                <th className="px-4 py-2.5">Customer Name</th>
                <th className="px-4 py-2.5">Membership No.</th>
                <th className="px-4 py-2.5 text-center">Coupon</th>
                {showBranch && <th className="px-4 py-2.5">Branch</th>}
                <th className="px-4 py-2.5 w-10" />
              </tr>
            </thead>
            <tbody>
              {transactions.map((t, i) => (
                <Fragment key={t.id}>
                {(i === 0 || transactions[i - 1].transactionDate !== t.transactionDate) && (
                  <tr className="border-t border-neutral-200 bg-neutral-50">
                    <td colSpan={showBranch ? 10 : 9} className="px-4 py-2 text-xs font-semibold text-neutral-700">
                      {t.transactionDate ? formatDate(t.transactionDate) : "No date"}
                      <span className="font-normal text-neutral-500">
                        {" "}
                        — {dayTotals.get(t.transactionDate ?? "")!.counts} allocation
                        {dayTotals.get(t.transactionDate ?? "")!.counts === 1 ? "" : "s"} ·{" "}
                        {dayTotals.get(t.transactionDate ?? "")!.points.toLocaleString()} points
                      </span>
                    </td>
                  </tr>
                )}
                <tr
                  onDoubleClick={
                    t.screenshotPath
                      ? async () => {
                          const urlOf = await getScreenshotUrls([t.screenshotPath!]);
                          if (urlOf[t.screenshotPath!]) setPreviewUrl(urlOf[t.screenshotPath!]);
                        }
                      : undefined
                  }
                  title={t.screenshotPath ? "Double-click to view the uploaded screenshot" : undefined}
                  ref={t.id === highlightId ? highlightRef : undefined}
                  className={`border-t border-neutral-100 transition-colors ${t.screenshotPath ? "cursor-pointer hover:bg-neutral-50" : ""} ${
                    t.id === highlightId ? "bg-amber-100 outline outline-2 outline-amber-400" : ""
                  }`}
                >
                  <td className="px-4 py-2.5 text-neutral-500">{i + 1}</td>
                  <td className="px-4 py-2.5 text-neutral-700">{t.transactionDate ? formatDate(t.transactionDate) : "—"}</td>
                  <td className="px-4 py-2.5 text-neutral-700">{t.transactionTime ?? "—"}</td>
                  <td className="px-4 py-2.5 text-center text-neutral-800 font-medium">{t.points}</td>
                  <td className="px-4 py-2.5 text-neutral-700">{t.productCategory ?? "—"}</td>
                  <td className="px-4 py-2.5 text-neutral-800 font-medium">{t.customerName}</td>
                  <td className="px-4 py-2.5 text-neutral-500">{t.membershipNumber ?? "—"}</td>
                  <td className="px-4 py-2.5 text-center">
                    {t.serviceCoupon ? (
                      <Check size={14} className="inline text-emerald-600" />
                    ) : (
                      <XIcon size={14} className="inline text-neutral-300" />
                    )}
                  </td>
                  {showBranch && <td className="px-4 py-2.5 text-neutral-600">{branchLabel(t.branch)}</td>}
                  <td className="px-4 py-2.5">
                    <button
                      onClick={() => setDeleting(t)}
                      className="text-neutral-500 hover:text-red-600 transition-colors p-1"
                      title="Delete transaction"
                      aria-label="Delete transaction"
                    >
                      <Trash2 size={14} />
                    </button>
                  </td>
                </tr>
                </Fragment>
              ))}
              {transactions.length === 0 && (
                <tr>
                  <td colSpan={showBranch ? 10 : 9} className="px-4 py-8 text-center text-neutral-500">
                    No point allocation transactions logged this month.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {deleting && (
        <ModalPortal><div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 px-4">
          <div className="bg-white border border-neutral-200 rounded-xl w-full max-w-sm p-6">
            <h2 className="text-sm font-semibold text-neutral-900 mb-2">Delete this transaction?</h2>
            <p className="text-sm text-neutral-600 mb-6">
              <span className="text-neutral-800 font-medium">{deleting.customerName}</span>&apos;s {deleting.points}-point
              allocation on {deleting.transactionDate ? formatDate(deleting.transactionDate) : "this date"} will be
              permanently removed. This can&apos;t be undone.
            </p>
            <div className="flex items-center justify-end gap-3">
              <button
                onClick={() => setDeleting(null)}
                className="text-sm font-medium text-neutral-600 hover:text-neutral-800 px-4 py-2 transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleDelete}
                disabled={isPending}
                className="bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors"
              >
                {isPending ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </div></ModalPortal>
      )}

      {previewUrl && (
        <ModalPortal><div
          className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 px-4 py-8"
          onClick={() => setPreviewUrl(null)}
        >
          <div className="relative max-w-lg w-full max-h-full" onClick={(e) => e.stopPropagation()}>
            <button
              onClick={() => setPreviewUrl(null)}
              className="absolute -top-3 -right-3 bg-white text-neutral-700 rounded-full p-1.5 shadow-lg hover:text-red-600"
              aria-label="Close"
            >
              <XIcon size={16} />
            </button>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={previewUrl}
              alt="Uploaded screenshot"
              className="w-full max-h-[85vh] object-contain rounded-xl shadow-2xl bg-white"
            />
          </div>
        </div></ModalPortal>
      )}
    </div>
  );
}
