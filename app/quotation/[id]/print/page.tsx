import { notFound } from "next/navigation";
import { getQuotationById } from "@/lib/quotation-actions";
import PrintButton from "../../../repairs/[id]/print/PrintButton";

export const dynamic = "force-dynamic";

const money = (n: number) => n.toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Same layout as the branch's "Cost for Repairs" sheet: logo, model and
// plate top-right, a numbered item table and the total, "Prepare by" below.
// Print from here, or choose "Save as PDF" in the print window.
export default async function PrintQuotationPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const q = await getQuotationById(id);
  if (!q) notFound();

  const date = new Date(q.createdAt).toLocaleDateString("en-GB", { timeZone: "Asia/Kuala_Lumpur" });
  // A few blank rows under the items, like the paper sheet, unless the
  // list is already long.
  const blanks = Math.max(0, 3 - Math.max(0, q.items.length - 13));

  return (
    <div className="min-h-screen bg-neutral-100 print:bg-white">
      <title>{`${q.quotationNo} ${q.plateNo}`.trim()}</title>
      <style>{`@page { size: A4; margin: 14mm; }`}</style>
      <div className="print:hidden sticky top-0 z-10 bg-white border-b border-neutral-200 px-6 py-3 flex items-center justify-between gap-3">
        <p className="text-sm text-neutral-600">To send as PDF: press Print, then choose “Save as PDF”.</p>
        <PrintButton />
      </div>

      <div className="max-w-3xl mx-auto bg-white p-10 print:p-0 print:max-w-none text-black">
        <div className="flex items-end justify-between gap-6">
          <img src="/bmm-logo-full.png" alt="Berjaya Mega Motors" className="h-20" />
          <div className="text-sm space-y-1 pb-1">
            <p>
              <span className="font-bold inline-block w-28 text-right">MODEL :</span> <span className="font-bold">{q.model || "—"}</span>
            </p>
            <p>
              <span className="font-bold inline-block w-28 text-right">NO PLATE :</span> <span className="font-bold">{q.plateNo || "—"}</span>
            </p>
          </div>
        </div>

        <div className="flex items-end justify-between mt-6 mb-3">
          <h1 className="text-base font-bold underline">COST FOR REPAIRS</h1>
          <div className="text-xs text-right space-y-0.5">
            <p>
              <span className="font-semibold">Quotation No :</span> {q.quotationNo}
            </p>
            <p>
              <span className="font-semibold">Date :</span> {date}
            </p>
          </div>
        </div>

        {(q.customerName || q.customerPhone) && (
          <p className="text-xs mb-3">
            <span className="font-semibold">Customer :</span> {q.customerName}
            {q.customerPhone ? ` (${q.customerPhone})` : ""}
          </p>
        )}

        <table className="w-full text-sm border-collapse border border-neutral-800">
          <thead>
            <tr className="bg-indigo-600 text-white print:[-webkit-print-color-adjust:exact] print:[print-color-adjust:exact]">
              <th className="border border-neutral-800 px-2 py-1.5 w-12">NO</th>
              <th className="border border-neutral-800 px-2 py-1.5">DESCRIPTION</th>
              <th className="border border-neutral-800 px-2 py-1.5 w-28">UNIT PRICE</th>
              <th className="border border-neutral-800 px-2 py-1.5 w-24">QUANTITY</th>
              <th className="border border-neutral-800 px-2 py-1.5 w-32">NETT AMOUNT</th>
            </tr>
          </thead>
          <tbody>
            {q.items.map((it, i) => (
              <tr key={i} className="font-semibold">
                <td className="border border-neutral-800 px-2 py-1 text-center">{i + 1}</td>
                <td className="border border-neutral-800 px-2 py-1 text-center">{it.description}</td>
                <td className="border border-neutral-800 px-2 py-1 text-center tabular-nums">{money(it.unitPrice)}</td>
                <td className="border border-neutral-800 px-2 py-1 text-center">{it.quantity}</td>
                <td className="border border-neutral-800 px-2 py-1 text-center tabular-nums">{money(it.unitPrice * it.quantity)}</td>
              </tr>
            ))}
            {Array.from({ length: blanks }).map((_, i) => (
              <tr key={`b${i}`}>
                <td className="border border-neutral-800 px-2 py-1">&nbsp;</td>
                <td className="border border-neutral-800" />
                <td className="border border-neutral-800" />
                <td className="border border-neutral-800" />
                <td className="border border-neutral-800" />
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="bg-indigo-100 font-bold print:[-webkit-print-color-adjust:exact] print:[print-color-adjust:exact]">
              <td className="border border-neutral-800" colSpan={3} />
              <td className="border border-neutral-800 px-2 py-1.5 text-center whitespace-nowrap">TOTAL COST</td>
              <td className="border border-neutral-800 px-2 py-1.5 text-center tabular-nums">{money(q.total)}</td>
            </tr>
          </tfoot>
        </table>

        <p className="text-sm font-bold mt-8">PREPARE BY : {q.preparedBy.toUpperCase()}</p>
      </div>
    </div>
  );
}
