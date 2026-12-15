"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { Plus, Trash2, Printer, Pencil, Search, FilePlus2 } from "lucide-react";
import type { Branch } from "@/lib/branch";
import { saveQuotationAction, deleteQuotationAction, type Quotation } from "@/lib/quotation-actions";
import { formatCurrency } from "@/lib/format";

export type Suggestion = { label: string; price: number };

type Line = { description: string; unitPrice: string; quantity: string };

const emptyLine = (): Line => ({ description: "", unitPrice: "", quantity: "1" });
const money = (n: number) => n.toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function QuotationClient({
  branch,
  quotations,
  suggestions,
  userName,
}: {
  branch: Branch;
  quotations: Quotation[];
  suggestions: Suggestion[];
  userName: string;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingNo, setEditingNo] = useState<string | null>(null);
  const [model, setModel] = useState("");
  const [plateNo, setPlateNo] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [preparedBy, setPreparedBy] = useState(userName);
  const [lines, setLines] = useState<Line[]>([emptyLine()]);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [pending, startTransition] = useTransition();

  const lineTotal = (l: Line) => (Number(l.unitPrice) || 0) * (Number(l.quantity) || 0);
  const total = lines.reduce((s, l) => s + lineTotal(l), 0);

  function setLine(i: number, patch: Partial<Line>) {
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  }

  function resetForm() {
    setEditingId(null);
    setEditingNo(null);
    setModel("");
    setPlateNo("");
    setCustomerName("");
    setCustomerPhone("");
    setPreparedBy(userName);
    setLines([emptyLine()]);
    setError(null);
  }

  function edit(q: Quotation) {
    setEditingId(q.id);
    setEditingNo(q.quotationNo);
    setModel(q.model);
    setPlateNo(q.plateNo);
    setCustomerName(q.customerName);
    setCustomerPhone(q.customerPhone);
    setPreparedBy(q.preparedBy || userName);
    setLines(
      q.items.length
        ? q.items.map((it) => ({ description: it.description, unitPrice: String(it.unitPrice), quantity: String(it.quantity) }))
        : [emptyLine()]
    );
    setError(null);
    setMessage(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function save(thenPrint: boolean) {
    setError(null);
    setMessage(null);
    // Open the tab now, while still inside the click — browsers block a
    // window opened later, after the save finishes.
    const printTab = thenPrint ? window.open("about:blank", "_blank") : null;
    startTransition(async () => {
      const res = await saveQuotationAction({
        id: editingId,
        branch,
        model,
        plateNo,
        customerName,
        customerPhone,
        preparedBy,
        items: lines.map((l) => ({
          description: l.description,
          unitPrice: Number(l.unitPrice) || 0,
          quantity: Number(l.quantity) || 0,
        })),
      });
      if ("error" in res) {
        printTab?.close();
        setError(res.error);
        return;
      }
      if (printTab) printTab.location.href = `/quotation/${res.id}/print`;
      setMessage(`Saved ${res.quotationNo}.`);
      resetForm();
    });
  }

  function remove(q: Quotation) {
    if (!window.confirm(`Delete quotation ${q.quotationNo} (${q.plateNo || "no plate"})? This can't be undone.`)) return;
    startTransition(async () => {
      const res = await deleteQuotationAction(q.id);
      if ("error" in res) setError(res.error);
      else if (editingId === q.id) resetForm();
    });
  }

  const shown = quotations.filter((q) => {
    const s = search.trim().toUpperCase().replace(/\s+/g, "");
    if (!s) return true;
    return [q.plateNo, q.quotationNo, q.customerName, q.model].some((v) => (v || "").toUpperCase().replace(/\s+/g, "").includes(s));
  });

  const input = "w-full border border-neutral-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-red-400";

  return (
    <div className="space-y-8 max-w-5xl">
      <section className="bg-white rounded-2xl border border-neutral-200 p-4 md:p-6 space-y-5">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <h2 className="font-semibold text-neutral-900">
            {editingNo ? `Editing ${editingNo}` : "New quotation"}
          </h2>
          {editingId && (
            <button onClick={resetForm} className="flex items-center gap-1.5 text-sm text-neutral-600 hover:text-neutral-900">
              <FilePlus2 size={15} /> Start a new one instead
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          <label className="text-xs font-medium text-neutral-600 space-y-1">
            <span>Model</span>
            <input className={input} value={model} onChange={(e) => setModel(e.target.value)} placeholder="e.g. Y16ZR" />
          </label>
          <label className="text-xs font-medium text-neutral-600 space-y-1">
            <span>No Plate</span>
            <input className={input} value={plateNo} onChange={(e) => setPlateNo(e.target.value)} placeholder="e.g. RAT 3659" />
          </label>
          <label className="text-xs font-medium text-neutral-600 space-y-1">
            <span>Prepared by</span>
            <input className={input} value={preparedBy} onChange={(e) => setPreparedBy(e.target.value)} />
          </label>
          <label className="text-xs font-medium text-neutral-600 space-y-1">
            <span>Customer name (optional)</span>
            <input className={input} value={customerName} onChange={(e) => setCustomerName(e.target.value)} />
          </label>
          <label className="text-xs font-medium text-neutral-600 space-y-1">
            <span>Customer phone (optional)</span>
            <input className={input} value={customerPhone} onChange={(e) => setCustomerPhone(e.target.value)} inputMode="tel" />
          </label>
        </div>


        <div className="overflow-x-auto">
          <table className="w-full text-sm min-w-[640px]">
            <thead>
              <tr className="bg-indigo-600 text-white text-xs uppercase">
                <th className="px-2 py-2 w-12">No</th>
                <th className="px-2 py-2 text-left">Description</th>
                <th className="px-2 py-2 w-32">Unit price</th>
                <th className="px-2 py-2 w-24">Quantity</th>
                <th className="px-2 py-2 w-32 text-right">Nett amount</th>
                <th className="px-2 py-2 w-10" />
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i} className="border-b border-neutral-100">
                  <td className="px-2 py-1.5 text-center text-neutral-500">{i + 1}</td>
                  <td className="px-2 py-1.5">
                    <ItemSearch
                      className={input}
                      value={l.description}
                      suggestions={suggestions}
                      onType={(v) => setLine(i, { description: v })}
                      onPick={(sg) => setLine(i, { description: sg.label, unitPrice: String(sg.price) })}
                    />
                  </td>
                  <td className="px-2 py-1.5">
                    <input
                      className={`${input} text-right`}
                      inputMode="decimal"
                      value={l.unitPrice}
                      onChange={(e) => setLine(i, { unitPrice: e.target.value.replace(/[^\d.]/g, "") })}
                      placeholder="0.00"
                    />
                  </td>
                  <td className="px-2 py-1.5">
                    <input
                      className={`${input} text-center`}
                      inputMode="numeric"
                      value={l.quantity}
                      onChange={(e) => setLine(i, { quantity: e.target.value.replace(/[^\d.]/g, "") })}
                    />
                  </td>
                  <td className="px-2 py-1.5 text-right font-medium tabular-nums">{money(lineTotal(l))}</td>
                  <td className="px-2 py-1.5 text-center">
                    <button
                      onClick={() => setLines((ls) => (ls.length === 1 ? [emptyLine()] : ls.filter((_, j) => j !== i)))}
                      className="text-neutral-400 hover:text-red-600"
                      aria-label={`Remove item ${i + 1}`}
                    >
                      <Trash2 size={16} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={4} className="px-2 pt-3 text-right font-semibold">
                  TOTAL COST
                </td>
                <td className="px-2 pt-3 text-right font-bold text-lg tabular-nums">{money(total)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>

        <button
          onClick={() => setLines((ls) => [...ls, emptyLine()])}
          className="flex items-center gap-1.5 text-sm font-medium text-indigo-600 hover:text-indigo-800"
        >
          <Plus size={16} /> Add item
        </button>

        {error && <p className="text-sm text-red-600">{error}</p>}
        {message && <p className="text-sm text-emerald-700">{message}</p>}

        <div className="flex gap-3 flex-wrap">
          <button
            onClick={() => save(true)}
            disabled={pending}
            className="flex items-center gap-1.5 bg-red-500 hover:bg-red-400 disabled:opacity-50 text-white text-sm font-medium px-4 py-2 rounded-lg"
          >
            <Printer size={15} /> Save &amp; Print / PDF
          </button>
          <button
            onClick={() => save(false)}
            disabled={pending}
            className="border border-neutral-300 hover:bg-neutral-50 disabled:opacity-50 text-sm font-medium px-4 py-2 rounded-lg"
          >
            Save only
          </button>
        </div>
      </section>

      <section className="space-y-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <h2 className="font-semibold text-neutral-900">Saved quotations ({quotations.length})</h2>
          <div className="relative">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400" />
            <input
              className="border border-neutral-300 rounded-lg pl-9 pr-3 py-2 text-sm w-64"
              placeholder="Search plate, number, name"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>
        <div className="bg-white rounded-2xl border border-neutral-200 overflow-x-auto">
          <table className="w-full text-sm min-w-[640px]">
            <thead className="text-xs text-neutral-500 uppercase border-b border-neutral-200">
              <tr>
                <th className="px-3 py-2 text-left">No</th>
                <th className="px-3 py-2 text-left">Date</th>
                <th className="px-3 py-2 text-left">Plate</th>
                <th className="px-3 py-2 text-left">Model</th>
                <th className="px-3 py-2 text-left">Customer</th>
                <th className="px-3 py-2 text-right">Total</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-3 py-6 text-center text-neutral-400">
                    No quotations yet.
                  </td>
                </tr>
              )}
              {shown.map((q) => (
                <tr key={q.id} className="border-b border-neutral-100 last:border-0">
                  <td className="px-3 py-2 font-medium">{q.quotationNo}</td>
                  <td className="px-3 py-2 text-neutral-600">
                    {new Date(q.createdAt).toLocaleDateString("en-GB", { timeZone: "Asia/Kuala_Lumpur" })}
                  </td>
                  <td className="px-3 py-2">{q.plateNo || "—"}</td>
                  <td className="px-3 py-2">{q.model || "—"}</td>
                  <td className="px-3 py-2">{q.customerName || "—"}</td>
                  <td className="px-3 py-2 text-right tabular-nums">{formatCurrency(q.total)}</td>
                  <td className="px-3 py-2">
                    <div className="flex justify-end gap-3">
                      <a href={`/quotation/${q.id}/print`} target="_blank" className="text-neutral-500 hover:text-neutral-900" aria-label="Print">
                        <Printer size={16} />
                      </a>
                      <button onClick={() => edit(q)} className="text-neutral-500 hover:text-neutral-900" aria-label="Edit">
                        <Pencil size={16} />
                      </button>
                      <button onClick={() => remove(q)} className="text-neutral-400 hover:text-red-600" aria-label="Delete">
                        <Trash2 size={16} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

// Search box for an item's description: every word typed must appear in the
// catalog name (any order), so "oil filter" finds "[Y15/Y16] OIL FILTER 5YP".
// Picking a match fills the description and its price; anything not in the
// catalog can still just be typed.
function ItemSearch({
  value,
  suggestions,
  onType,
  onPick,
  className,
}: {
  value: string;
  suggestions: Suggestion[];
  onType: (v: string) => void;
  onPick: (s: Suggestion) => void;
  className: string;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; width: number } | null>(null);

  const words = value.toUpperCase().split(/\s+/).filter(Boolean);
  const matches =
    words.length === 0 ? [] : suggestions.filter((sg) => words.every((w) => sg.label.includes(w))).slice(0, 12);

  // The item table scrolls sideways on phones, which would cut off a normal
  // dropdown, so the list is placed on screen right under the box instead.
  function place() {
    const r = boxRef.current?.getBoundingClientRect();
    if (r) setPos({ left: r.left, top: r.bottom + 4, width: Math.max(r.width, 320) });
  }

  // Keep the list under the box while the page scrolls.
  useEffect(() => {
    if (!open) return;
    const follow = () => place();
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    return () => {
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
    };
  }, [open]);

  function pick(sg: Suggestion) {
    onPick(sg);
    setOpen(false);
  }

  return (
    <div className="relative">
      <div className="relative" ref={boxRef}>
        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-400 pointer-events-none" />
        <input
          className={`${className} pl-8`}
          value={value}
          placeholder="Search or type a part, oil or labour"
          onChange={(e) => {
            onType(e.target.value);
            place();
            setOpen(true);
            setActive(0);
          }}
          onFocus={() => {
            place();
            setOpen(true);
          }}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (!open || matches.length === 0) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((a) => Math.min(a + 1, matches.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              pick(matches[active]);
            } else if (e.key === "Escape") {
              setOpen(false);
            }
          }}
        />
      </div>
      {open && pos && matches.length > 0 && (
        <ul
          style={{ position: "fixed", left: pos.left, top: pos.top, width: pos.width }}
          className="z-50 max-h-72 overflow-auto bg-white border border-neutral-200 rounded-lg shadow-lg text-sm"
        >
          {matches.map((sg, k) => (
            <li key={`${sg.label}-${k}`}>
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(sg)}
                className={`w-full flex justify-between gap-3 px-3 py-2 text-left ${k === active ? "bg-indigo-50" : "hover:bg-neutral-50"}`}
              >
                <span>{sg.label}</span>
                <span className="text-neutral-500 tabular-nums shrink-0">RM {sg.price.toFixed(2)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
