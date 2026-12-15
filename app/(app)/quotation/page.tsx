import { requirePage } from "@/lib/current-user";
import { getAllCatalogProducts, getLabourCharges } from "@/lib/catalog-actions";
import { getQuotations } from "@/lib/quotation-actions";
import { branchLabel } from "@/lib/branch";
import PageHeader from "@/components/PageHeader";
import QuotationClient, { type Suggestion } from "./QuotationClient";

export const dynamic = "force-dynamic";

export default async function QuotationPage() {
  const user = await requirePage("quotation");
  const [{ branch, quotations }, products, labour] = await Promise.all([
    getQuotations(),
    getAllCatalogProducts(),
    getLabourCharges(),
  ]);

  // Catalog parts/oils and labour charges, offered as suggestions while
  // typing a description — picking one fills in its price.
  const suggestions: Suggestion[] = [
    ...products.map((p) => ({
      label: [p.productName, p.spec].filter(Boolean).join(" ").toUpperCase(),
      price: p.price,
    })),
    ...labour.map((l) => ({
      label: `LABOUR - ${l.description}`.toUpperCase(),
      price: Number(String(l.price0to125cc).replace(/[^\d.]/g, "")) || 0,
    })),
  ];

  return (
    <div className="flex flex-col h-full">
      <PageHeader title="Quotation" subtitle={`${branchLabel(branch)} — cost for repairs to give the customer`} />
      <div className="p-4 md:p-8">
        <QuotationClient branch={branch} quotations={quotations} suggestions={suggestions} userName={user.name} />
      </div>
    </div>
  );
}
