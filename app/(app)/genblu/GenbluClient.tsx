"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { Plus, Download, X, Pencil, Trash2, Search, Award, ChevronDown, ChevronUp, MessageSquareWarning } from "lucide-react";
import {
  addGenbluRegistrationAction,
  updateGenbluRegistrationAction,
  deleteGenbluRegistrationAction,
  getScreenshotUrls,
} from "@/lib/genblu-actions";
import { BRANCHES, branchLabel, type Branch, type BranchSelection } from "@/lib/branch";
import { formatDate, formatCurrency, toCsv } from "@/lib/format";
import type { Mechanic } from "@/lib/types";
import ModalPortal from "@/components/ModalPortal";
import { useGenbluDates, inGenbluDates } from "./GenbluTabs";
import { looseIncludes } from "@/lib/search";

type RegWithUrl = {
  id: string;
  branch: Branch;
  salespersonName: string;
  salespersonCode: string;
  customerName: string;
  customerPlateNo: string;
  screenshotPath: string | null;
  extraScreenshotPaths?: string[];
  createdAt: string;
  points: number;
  pointsAreActual: boolean;
  source: "new_customer" | "has_jobsheet";
  nameMismatchRemark: string | null;
};

// The page already limits what's fetched to the last 6 months (see
// app/(app)/genblu/page.tsx), but that can still be hundreds of rows for a
// busy branch — collapsing the on-screen table behind "View All" is what
// actually keeps a normal visit to this page (nobody scrolling to the very
// bottom) fast to render, same pattern as the Dashboard's Services Combo list.
const COLLAPSED_COUNT = 50;

// Registration timestamps are stored in UTC — filter on the Malaysia date.
function monthLabel(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleString("en-MY", { month: "long", year: "numeric" });
}

export default function GenbluClient({
  registrations,
  mechanics,
  branch,
  branchSelection,
  locked,
  exportName,
}: {
  exportName: string;
  registrations: RegWithUrl[];
  mechanics: Mechanic[];
  branch: Branch;
  branchSelection: BranchSelection;
  locked: boolean;
}) {
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<RegWithUrl | null>(null);
  const [deleting, setDeleting] = useState<RegWithUrl | null>(null);
  const [lightboxUrls, setLightboxUrls] = useState<string[] | null>(null);

  // Screenshot links are fetched when a row is opened, not with the page.
  async function openScreenshots(paths: string[]) {
    const urlOf = await getScreenshotUrls(paths);
    const urls = paths.map((p) => urlOf[p]).filter((u): u is string => !!u);
    if (urls.length) setLightboxUrls(urls);
  }
  const { months, month, setMonth, fromDate, setFromDate, toDate, setToDate } = useGenbluDates();
  const [query, setQuery] = useState("");
  // Narrows the list to one person who registered the customer. Names are
  // matched ignoring case, since the same person is sometimes typed "Afriena"
  // and sometimes "afriena".
  const [person, setPerson] = useState("");
  // Registrations where the customer never got the points (Jason, 2026-12-03).
  const [noPoints, setNoPoints] = useState(false);
  const people = useMemo(() => {
    const byKey = new Map<string, string>();
    for (const r of registrations) {
      const name = r.salespersonName.trim();
      if (name && !byKey.has(name.toLowerCase())) byKey.set(name.toLowerCase(), name);
    }
    return [...byKey.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [registrations]);
  const [isPending, startTransition] = useTransition();
  const [openRemarkId, setOpenRemarkId] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  // Picking a month fills From/To with that month, so the table and the
  // export always show the same rows.
  function pickMonth(ym: string) {
    setMonth(ym);
    if (!ym) {
      setFromDate("");
      setToDate("");
      return;
    }
    const [y, m] = ym.split("-").map(Number);
    setFromDate(`${ym}-01`);
    setToDate(`${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`);
  }

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return registrations.filter((r) => {
      if (person && r.salespersonName.trim().toLowerCase() !== person) return false;
      if (noPoints && r.points !== 0) return false;
      if (q && !r.customerName.toLowerCase().includes(q) && !looseIncludes(r.customerPlateNo, q)) return false;
      return inGenbluDates(r.createdAt, fromDate, toDate);
    });
  }, [registrations, query, person, noPoints, fromDate, toDate]);

  useEffect(() => {
    setShowAll(false);
  }, [query, person, noPoints, fromDate, toDate]);

  const visibleRows = showAll ? visible : visible.slice(0, COLLAPSED_COUNT);
  const hiddenCount = visible.length - visibleRows.length;

  // Exports exactly the rows on screen — this tab, with the same search and
  // dates — so a Salesman export can't pick up Admin registrations.
  function handleExport() {
    const rows = visible.map((r) => [
      r.customerName,
      r.customerPlateNo,
      r.salespersonName,
      r.salespersonCode,
      formatDate(r.createdAt),
      branchLabel(r.branch),
      // Same as the Points column: a screenshot reading is exact, a
      // spending estimate gets "~", and nothing known stays blank.
      r.pointsAreActual ? r.points : r.points > 0 ? `~${r.points}` : "",
    ]);
    const csv = toCsv(["Customer Name", "Customer Plate No", "Registered By", "Code", "Date", "Branch", "Points"], rows);
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const suffix = fromDate || toDate ? `-${fromDate || "start"}_${toDate || "end"}` : "";
    a.download = `bmm-genblu-${exportName}-${branchSelection}${suffix}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleDelete() {
    if (!deleting) return;
    startTransition(async () => {
      await deleteGenbluRegistrationAction(deleting.id, deleting.branch);
      setDeleting(null);
    });
  }

  return (
    <div>
      <div className="flex items-center justify-between gap-3 mb-4 flex-wrap">
        <div className="relative">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-500" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search customer name or plate…"
            className="bg-white border border-neutral-200 rounded-lg pl-8 pr-3 py-2 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50 w-64"
          />
        </div>
        <div className="flex items-center gap-3 flex-wrap">
        <label className="flex items-center gap-1.5 text-sm text-neutral-700 cursor-pointer">
          <input type="checkbox" checked={noPoints} onChange={(e) => setNoPoints(e.target.checked)} className="accent-red-600" />
          Points not given
        </label>
        <div className="relative">
          <select
            value={person}
            onChange={(e) => setPerson(e.target.value)}
            className="appearance-none bg-white border border-neutral-200 hover:border-red-300 rounded-lg pl-3.5 pr-9 py-2 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50 focus:ring-2 focus:ring-red-100 transition-colors cursor-pointer"
          >
            <option value="">All Staff</option>
            {people.map(([key, name]) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
          </select>
          <ChevronDown size={15} className="absolute right-3 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
        </div>
        <div className="relative">
          <select
            value={month}
            onChange={(e) => pickMonth(e.target.value)}
            className="appearance-none bg-white border border-neutral-200 hover:border-red-300 rounded-lg pl-3.5 pr-9 py-2 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50 focus:ring-2 focus:ring-red-100 transition-colors cursor-pointer"
          >
            {!month && (
              <option value="" disabled>
                Custom dates
              </option>
            )}
            {months.map((m) => (
              <option key={m} value={m}>
                {monthLabel(m)}
              </option>
            ))}
          </select>
          <ChevronDown size={15} className="absolute right-3 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <label className="text-xs font-medium text-neutral-500">From</label>
          <input
            type="date"
            value={fromDate}
            onChange={(e) => {
              setFromDate(e.target.value);
              setMonth("");
            }}
            className="bg-white border border-neutral-200 rounded-lg px-2.5 py-2 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50"
          />
          <label className="text-xs font-medium text-neutral-500">To</label>
          <input
            type="date"
            value={toDate}
            onChange={(e) => {
              setToDate(e.target.value);
              setMonth("");
            }}
            className="bg-white border border-neutral-200 rounded-lg px-2.5 py-2 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50"
          />
        </div>
        <button
          onClick={handleExport}
          className="flex items-center gap-1.5 bg-neutral-100 hover:bg-neutral-200 disabled:opacity-50 text-neutral-800 text-sm font-medium px-4 py-2 rounded-lg transition-colors whitespace-nowrap"
        >
          <Download size={15} /> Export to Excel / CSV
        </button>
        <button
          onClick={() => setModalOpen(true)}
          className="flex items-center gap-1.5 bg-red-500 hover:bg-red-400 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors whitespace-nowrap"
        >
          <Plus size={15} /> New Registration
        </button>
        </div>
      </div>

      <div className="bg-white border border-neutral-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-neutral-50 text-left text-xs font-medium text-neutral-500 uppercase tracking-wide">
                <th className="px-4 py-2.5">Customer Name</th>
                <th className="px-4 py-2.5">Plate No.</th>
                <th className="px-4 py-2.5">Registered By</th>
                <th className="px-4 py-2.5">Date</th>
                <th className="px-4 py-2.5">Branch</th>
                <th className="px-4 py-2.5">Points</th>
                <th className="px-4 py-2.5 w-16" />
              </tr>
            </thead>
            <tbody>
              {visibleRows.map((r) => (
                <tr
                  key={r.id}
                  className={`border-t border-neutral-100 ${r.screenshotPath ? "cursor-pointer hover:bg-neutral-50" : ""}`}
                  onDoubleClick={() => r.screenshotPath && void openScreenshots([r.screenshotPath, ...(r.extraScreenshotPaths ?? [])])}
                  title={r.screenshotPath ? ((r.extraScreenshotPaths?.length ?? 0) > 0 ? "Double-click to view all uploaded screenshots" : "Double-click to view the uploaded screenshot") : undefined}
                >
                  <td className="px-4 py-2.5 text-neutral-800 font-medium">
                    <span className="relative inline-flex items-center gap-1.5">
                      {r.customerName || "—"}
                      {r.nameMismatchRemark && (
                        <>
                          <button
                            type="button"
                            onClick={() => setOpenRemarkId((cur) => (cur === r.id ? null : r.id))}
                            className="shrink-0"
                          >
                            <MessageSquareWarning size={13} className="text-amber-500 shrink-0" />
                          </button>
                          {openRemarkId === r.id && (
                            <>
                              <div className="fixed inset-0 z-10" onClick={() => setOpenRemarkId(null)} />
                              <div className="absolute left-0 top-full mt-1 z-20 w-56 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-normal text-amber-800 shadow-lg">
                                <div className="font-semibold text-amber-900 mb-0.5">Name mismatch note</div>
                                {r.nameMismatchRemark}
                              </div>
                            </>
                          )}
                        </>
                      )}
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-neutral-700">{r.customerPlateNo}</td>
                  <td className="px-4 py-2.5 text-neutral-600">
                    {r.salespersonName} {r.salespersonCode && `(${r.salespersonCode})`}
                  </td>
                  <td className="px-4 py-2.5 text-neutral-500 whitespace-nowrap">{formatDate(r.createdAt)}</td>
                  <td className="px-4 py-2.5 text-neutral-600 whitespace-nowrap">{branchLabel(r.branch)}</td>
                  <td className="px-4 py-2.5">
                    {/* A real screenshot reading (pointsAreActual) shows even
                        when it's genuinely 0 — a brand-new member with a
                        confirmed zero balance is real data, not "nothing to
                        show". The estimated-from-spending fallback still
                        hides at 0 though, since that case means there's no
                        screenshot AND no matching job spend either — nothing
                        actually known yet, not a confirmed zero. */}
                    {(r.pointsAreActual || r.points > 0) &&
                      (r.pointsAreActual ? (
                        <span
                          className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 bg-amber-500/10 border border-amber-500/20 rounded-full px-2 py-0.5 whitespace-nowrap"
                          title="Read straight off the customer's GenBlu app screenshot"
                        >
                          <Award size={11} /> {r.points.toLocaleString()}
                        </span>
                      ) : (
                        <span
                          className="inline-flex items-center gap-1 text-xs font-medium text-neutral-600 bg-neutral-100 border border-neutral-200 rounded-full px-2 py-0.5 whitespace-nowrap"
                          title="No screenshot balance on file yet — estimated from job spending"
                        >
                          <Award size={11} /> ~{r.points.toLocaleString()} ({formatCurrency(r.points)})
                        </span>
                      ))}
                    {/* Salesman sign-up for a customer who already had points:
                        still a new-bike registration, just noted. */}
                    {exportName === "salesman" && r.pointsAreActual && r.points !== 0 && r.points !== 100 && (
                      <span className="block text-[11px] text-neutral-500 mt-0.5 whitespace-nowrap">Already a member</span>
                    )}
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => setEditing(r)}
                        className="text-neutral-500 hover:text-red-600 transition-colors p-1"
                        title="Edit registration"
                        aria-label="Edit registration"
                      >
                        <Pencil size={14} />
                      </button>
                      <button
                        onClick={() => setDeleting(r)}
                        className="text-neutral-500 hover:text-red-600 transition-colors p-1"
                        title="Delete registration"
                        aria-label="Delete registration"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
              {visible.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-neutral-500">
                    {registrations.length === 0 ? "No GenBlu registrations yet." : "No registrations match your search."}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {visible.length > COLLAPSED_COUNT && (
          <div className="px-4 py-3 border-t border-neutral-100">
            <button
              onClick={() => setShowAll((v) => !v)}
              className="flex items-center gap-1.5 text-sm font-medium text-red-600 hover:text-red-700 transition-colors"
            >
              {showAll ? (
                <>
                  <ChevronUp size={15} /> Show Less
                </>
              ) : (
                <>
                  <ChevronDown size={15} /> View All ({visible.length - COLLAPSED_COUNT} more)
                </>
              )}
            </button>
          </div>
        )}
      </div>

      {modalOpen && (
        <RegisterModal branch={branch} locked={locked} mechanics={mechanics} onClose={() => setModalOpen(false)} />
      )}

      {editing && (
        <EditModal registration={editing} mechanics={mechanics} onClose={() => setEditing(null)} />
      )}

      {deleting && (
        <ModalPortal><div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 px-4">
          <div className="bg-white border border-neutral-200 rounded-xl w-full max-w-sm p-6">
            <h2 className="text-sm font-semibold text-neutral-900 mb-2">Delete this registration?</h2>
            <p className="text-sm text-neutral-600 mb-6">
              <span className="text-neutral-800 font-medium">{deleting.salespersonName}</span>&apos;s registration for
              plate <span className="text-neutral-800 font-medium">{deleting.customerPlateNo}</span> will be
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

      {lightboxUrls && (
        <ModalPortal><div
          className="fixed inset-0 bg-black/90 z-50 overflow-y-auto px-4 py-8"
          onClick={() => setLightboxUrls(null)}
        >
          <button
            onClick={() => setLightboxUrls(null)}
            className="fixed top-5 right-5 text-white/80 hover:text-white transition-colors"
            aria-label="Close"
          >
            <X size={28} />
          </button>
          <div className="flex flex-wrap items-start justify-center gap-4 min-h-full">
            {lightboxUrls.map((url) => (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img
                key={url}
                src={url}
                alt="GenBlu screenshot full size"
                className={`object-contain ${lightboxUrls.length > 1 ? "max-w-[48%] max-h-[90vh]" : "max-w-full max-h-[90vh]"}`}
              />
            ))}
          </div>
        </div></ModalPortal>
      )}
    </div>
  );
}

function RegisterModal({
  branch,
  locked,
  mechanics,
  onClose,
}: {
  branch: Branch;
  locked: boolean;
  mechanics: Mechanic[];
  onClose: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  const [regBranch, setRegBranch] = useState<Branch>(branch);
  const branchMechanics = mechanics.filter((m) => m.branch === regBranch);
  const [salespersonId, setSalespersonId] = useState(branchMechanics[0]?.id ?? "custom");

  const selectedMechanic = branchMechanics.find((m) => m.id === salespersonId) ?? null;

  function handleBranchChange(next: Branch) {
    setRegBranch(next);
    const nextMechanics = mechanics.filter((m) => m.branch === next);
    setSalespersonId(nextMechanics[0]?.id ?? "custom");
  }

  function handleSubmit(formData: FormData) {
    if (selectedMechanic) {
      formData.set("salesperson_name", selectedMechanic.shortName);
      formData.set("salesperson_code", selectedMechanic.shortCode);
    }
    startTransition(async () => {
      const result = await addGenbluRegistrationAction(formData);
      if (result && "error" in result) {
        setError(result.error);
        return;
      }
      onClose();
    });
  }

  return (
    <ModalPortal><div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 px-4">
      <div className="bg-white border border-neutral-200 rounded-xl w-full max-w-sm p-6">
        <h2 className="text-sm font-semibold text-neutral-900 mb-5">New GenBlu Registration</h2>
        <form action={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-neutral-600 mb-1.5">Branch</label>
            <div className="relative">
              <select
                name="branch"
                value={regBranch}
                onChange={(e) => handleBranchChange(e.target.value as Branch)}
                disabled={locked}
                className="w-full appearance-none bg-neutral-50 border border-neutral-200 hover:border-red-300 rounded-xl pl-3.5 pr-9 py-2.5 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50 focus:ring-2 focus:ring-red-100 transition-colors cursor-pointer disabled:opacity-60"
              >
                {BRANCHES.map((b) => (
                  <option key={b.value} value={b.value}>
                    {b.label}
                  </option>
                ))}
              </select>
              <ChevronDown size={15} className="absolute right-3 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
            </div>
            <p className="text-xs text-neutral-500 mt-1.5">Pick the branch first — it decides which salespeople show up below.</p>
          </div>
          <div>
            <label className="block text-xs font-medium text-neutral-600 mb-1.5">Salesperson Name *</label>
            {branchMechanics.length > 0 ? (
              <div className="relative">
                <select
                  value={salespersonId}
                  onChange={(e) => setSalespersonId(e.target.value)}
                  className="w-full appearance-none bg-neutral-50 border border-neutral-200 hover:border-red-300 rounded-xl pl-3.5 pr-9 py-2.5 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50 focus:ring-2 focus:ring-red-100 transition-colors cursor-pointer"
                >
                  {branchMechanics.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.shortName} ({m.shortCode})
                    </option>
                  ))}
                  <option value="custom">Other (type manually)</option>
                </select>
                <ChevronDown size={15} className="absolute right-3 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
              </div>
            ) : (
              <input
                type="text"
                name="salesperson_name"
                required
                className="w-full bg-neutral-50 border border-neutral-200 rounded-lg px-3.5 py-2.5 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50"
              />
            )}
          </div>

          {(branchMechanics.length === 0 || salespersonId === "custom") && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-neutral-600 mb-1.5">Name</label>
                <input
                  type="text"
                  name="salesperson_name"
                  required
                  className="w-full bg-neutral-50 border border-neutral-200 rounded-lg px-3.5 py-2.5 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-neutral-600 mb-1.5">Code</label>
                <input
                  type="text"
                  name="salesperson_code"
                  placeholder="e.g. NJ"
                  className="w-full bg-neutral-50 border border-neutral-200 rounded-lg px-3.5 py-2.5 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50"
                />
              </div>
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-neutral-600 mb-1.5">Customer Name</label>
            <input
              type="text"
              name="customer_name"
              className="w-full bg-neutral-50 border border-neutral-200 rounded-lg px-3.5 py-2.5 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50"
            />
            <p className="text-xs text-neutral-500 mt-1.5">Used to match this customer's spending to GenBlu points.</p>
          </div>
          <div>
            <label className="block text-xs font-medium text-neutral-600 mb-1.5">Customer Plate No. *</label>
            <input
              type="text"
              name="customer_plate_no"
              required
              className="w-full bg-neutral-50 border border-neutral-200 rounded-lg px-3.5 py-2.5 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-neutral-600 mb-1.5">Screenshot</label>
            <input
              type="file"
              name="screenshot"
              accept="image/*"
              className="w-full text-sm text-neutral-700 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:bg-neutral-100 file:text-neutral-800 file:text-xs"
            />
          </div>

          {error && <p className="text-sm text-red-700">{error}</p>}

          <div className="flex items-center justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="text-sm font-medium text-neutral-600 hover:text-neutral-800 px-4 py-2 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isPending}
              className="bg-red-500 hover:bg-red-400 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors"
            >
              {isPending ? "Saving…" : "Register"}
            </button>
          </div>
        </form>
      </div>
    </div></ModalPortal>
  );
}

function EditModal({
  registration,
  mechanics,
  onClose,
}: {
  registration: RegWithUrl;
  mechanics: Mechanic[];
  onClose: () => void;
}) {
  const branchMechanics = mechanics.filter((m) => m.branch === registration.branch);
  const matchingMechanic = branchMechanics.find(
    (m) => m.shortName === registration.salespersonName && m.shortCode === registration.salespersonCode
  );
  const [salespersonId, setSalespersonId] = useState(matchingMechanic?.id ?? "custom");
  const [salespersonName, setSalespersonName] = useState(registration.salespersonName);
  const [salespersonCode, setSalespersonCode] = useState(registration.salespersonCode);
  const [customerName, setCustomerName] = useState(registration.customerName);
  const [plateNo, setPlateNo] = useState(registration.customerPlateNo);
  const [screenshot, setScreenshot] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [currentScreenshotUrl, setCurrentScreenshotUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!registration.screenshotPath) return;
    let cancelled = false;
    getScreenshotUrls([registration.screenshotPath]).then((m) => {
      if (!cancelled) setCurrentScreenshotUrl(m[registration.screenshotPath!] ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [registration.screenshotPath]);
  const [isPending, startTransition] = useTransition();

  function handleMechanicChange(id: string) {
    setSalespersonId(id);
    const m = branchMechanics.find((m) => m.id === id);
    if (m) {
      setSalespersonName(m.shortName);
      setSalespersonCode(m.shortCode);
    }
  }

  function handleSave(confirmDuplicate = false) {
    startTransition(async () => {
      const result = await updateGenbluRegistrationAction(registration.id, registration.branch, {
        salespersonName,
        salespersonCode,
        customerName,
        customerPlateNo: plateNo,
        screenshot,
        confirmDuplicate,
      });
      if (result && "warning" in result) {
        if (window.confirm(result.warning)) handleSave(true);
        return;
      }
      if (result && "error" in result) {
        setError(result.error);
        return;
      }
      onClose();
    });
  }

  return (
    <ModalPortal><div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 px-4">
      <div className="bg-white border border-neutral-200 rounded-xl w-full max-w-sm p-6">
        <h2 className="text-sm font-semibold text-neutral-900 mb-5">Edit GenBlu Registration</h2>
        <div className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-neutral-600 mb-1.5">Salesperson Name *</label>
            {branchMechanics.length > 0 ? (
              <div className="relative">
                <select
                  value={salespersonId}
                  onChange={(e) => handleMechanicChange(e.target.value)}
                  className="w-full appearance-none bg-neutral-50 border border-neutral-200 hover:border-red-300 rounded-xl pl-3.5 pr-9 py-2.5 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50 focus:ring-2 focus:ring-red-100 transition-colors cursor-pointer"
                >
                  {branchMechanics.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.shortName} ({m.shortCode})
                    </option>
                  ))}
                  <option value="custom">Other (type manually)</option>
                </select>
                <ChevronDown size={15} className="absolute right-3 top-1/2 -translate-y-1/2 text-neutral-500 pointer-events-none" />
              </div>
            ) : null}
          </div>

          {(branchMechanics.length === 0 || salespersonId === "custom") && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-neutral-600 mb-1.5">Name</label>
                <input
                  type="text"
                  value={salespersonName}
                  onChange={(e) => setSalespersonName(e.target.value)}
                  className="w-full bg-neutral-50 border border-neutral-200 rounded-lg px-3.5 py-2.5 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-neutral-600 mb-1.5">Code</label>
                <input
                  type="text"
                  value={salespersonCode}
                  onChange={(e) => setSalespersonCode(e.target.value)}
                  placeholder="e.g. NJ"
                  className="w-full bg-neutral-50 border border-neutral-200 rounded-lg px-3.5 py-2.5 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50"
                />
              </div>
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-neutral-600 mb-1.5">Customer Name</label>
            <input
              type="text"
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
              className="w-full bg-neutral-50 border border-neutral-200 rounded-lg px-3.5 py-2.5 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-neutral-600 mb-1.5">Customer Plate No. *</label>
            <input
              type="text"
              value={plateNo}
              onChange={(e) => setPlateNo(e.target.value)}
              className="w-full bg-neutral-50 border border-neutral-200 rounded-lg px-3.5 py-2.5 text-sm text-neutral-800 focus:outline-none focus:border-red-500/50"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-neutral-600 mb-1.5">Screenshot</label>
            {currentScreenshotUrl && !screenshot && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={currentScreenshotUrl}
                alt="Current GenBlu screenshot"
                className="w-full h-28 object-cover rounded-lg border border-neutral-200 mb-2"
              />
            )}
            <input
              type="file"
              accept="image/*"
              onChange={(e) => setScreenshot(e.target.files?.[0] ?? null)}
              className="w-full text-sm text-neutral-700 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:bg-neutral-100 file:text-neutral-800 file:text-xs"
            />
            <p className="text-xs text-neutral-500 mt-1.5">
              {registration.screenshotPath ? "Pick a new photo to replace the one above." : "No screenshot on file yet."}
            </p>
          </div>
        </div>

        {error && <p className="text-sm text-red-700 mt-4">{error}</p>}

        <div className="flex items-center justify-end gap-3 mt-6">
          <button
            onClick={onClose}
            className="text-sm font-medium text-neutral-600 hover:text-neutral-800 px-4 py-2 transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={() => handleSave()}
            disabled={isPending || !salespersonName.trim() || !plateNo.trim()}
            className="bg-red-500 hover:bg-red-400 disabled:opacity-40 disabled:cursor-not-allowed text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors"
          >
            {isPending ? "Saving…" : "Save Changes"}
          </button>
        </div>
      </div>
    </div></ModalPortal>
  );
}
