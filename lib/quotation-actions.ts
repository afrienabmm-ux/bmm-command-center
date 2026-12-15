"use server";

import { revalidatePath } from "next/cache";
import { supabaseAdmin } from "./supabase-server";
import { requireApproved, requirePage, assertCanEditBranch, getActiveBranch } from "./current-user";
import type { Branch } from "./branch";

// A "Cost for Repairs" quotation a PIC prepares for a customer before the
// work is done, printed or saved as PDF from the Quotation page. Items are
// stored as they were typed so a quotation always reprints exactly as given.

export type QuotationItem = { description: string; unitPrice: number; quantity: number };

export type Quotation = {
  id: string;
  branch: Branch;
  quotationNo: string;
  model: string;
  plateNo: string;
  customerName: string;
  customerPhone: string;
  items: QuotationItem[];
  total: number;
  preparedBy: string;
  createdAt: string;
  updatedAt: string;
};

type Row = {
  id: string;
  branch: Branch;
  quotation_no: string;
  model: string | null;
  plate_no: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  items: QuotationItem[] | null;
  total: number | string;
  prepared_by: string | null;
  created_at: string;
  updated_at: string;
};

function toQuotation(r: Row): Quotation {
  return {
    id: r.id,
    branch: r.branch,
    quotationNo: r.quotation_no,
    model: r.model ?? "",
    plateNo: r.plate_no ?? "",
    customerName: r.customer_name ?? "",
    customerPhone: r.customer_phone ?? "",
    items: (r.items ?? []).map((it) => ({
      description: String(it.description ?? ""),
      unitPrice: Number(it.unitPrice) || 0,
      quantity: Number(it.quantity) || 0,
    })),
    total: Number(r.total) || 0,
    preparedBy: r.prepared_by ?? "",
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const BRANCH_CODE: Record<Branch, string> = { kapar: "HQ", setia_alam: "ST", puncak_alam: "PA" };

// Money is rounded to sen so the stored total always matches what prints.
const sen = (n: number) => Math.round(n * 100) / 100;

function cleanItems(items: QuotationItem[]): QuotationItem[] {
  return items
    .map((it) => ({
      description: (it.description ?? "").trim(),
      unitPrice: sen(Math.max(0, Number(it.unitPrice) || 0)),
      quantity: Math.max(0, Number(it.quantity) || 0),
    }))
    .filter((it) => it.description || it.unitPrice > 0);
}

export async function getQuotations(): Promise<{ branch: Branch; quotations: Quotation[] }> {
  const user = await requirePage("quotation");
  const branch = await getActiveBranch(user);
  const { data, error } = await supabaseAdmin
    .from("cc_quotations")
    .select("*")
    .eq("branch", branch)
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) throw new Error(error.message);
  return { branch, quotations: (data as Row[]).map(toQuotation) };
}

export async function getQuotationById(id: string): Promise<Quotation | null> {
  const user = await requirePage("quotation");
  const { data, error } = await supabaseAdmin.from("cc_quotations").select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const q = toQuotation(data as Row);
  assertCanEditBranch(user, q.branch);
  return q;
}

// Next number for this branch: QT-HQ-0001, QT-HQ-0002, ... Retried on the
// rare clash (two PICs saving at the same moment) since quotation_no is unique.
async function nextQuotationNo(branch: Branch): Promise<string> {
  const prefix = `QT-${BRANCH_CODE[branch]}-`;
  const { data } = await supabaseAdmin
    .from("cc_quotations")
    .select("quotation_no")
    .eq("branch", branch)
    .like("quotation_no", `${prefix}%`)
    .order("quotation_no", { ascending: false })
    .limit(1);
  const last = Number((data?.[0]?.quotation_no ?? "").slice(prefix.length)) || 0;
  return `${prefix}${String(last + 1).padStart(4, "0")}`;
}

export async function saveQuotationAction(input: {
  id?: string | null;
  branch: Branch;
  model: string;
  plateNo: string;
  customerName: string;
  customerPhone: string;
  preparedBy: string;
  items: QuotationItem[];
}): Promise<{ error: string } | { id: string; quotationNo: string }> {
  const user = await requireApproved();
  assertCanEditBranch(user, input.branch);

  const items = cleanItems(input.items);
  if (items.length === 0) return { error: "Add at least one item." };
  if (items.some((it) => !it.description)) return { error: "Every item needs a description." };
  const total = sen(items.reduce((s, it) => s + it.unitPrice * it.quantity, 0));

  const fields = {
    model: input.model.trim().toUpperCase() || null,
    plate_no: input.plateNo.trim().toUpperCase() || null,
    customer_name: input.customerName.trim() || null,
    customer_phone: input.customerPhone.trim() || null,
    prepared_by: input.preparedBy.trim() || user.name || null,
    items,
    total,
    updated_at: new Date().toISOString(),
  };

  if (input.id) {
    const { data: existing } = await supabaseAdmin.from("cc_quotations").select("branch").eq("id", input.id).maybeSingle();
    if (!existing) return { error: "This quotation no longer exists." };
    assertCanEditBranch(user, existing.branch as Branch);
    const { data, error } = await supabaseAdmin
      .from("cc_quotations")
      .update(fields)
      .eq("id", input.id)
      .select("id, quotation_no")
      .single();
    if (error) return { error: error.message };
    revalidatePath("/quotation");
    return { id: data.id, quotationNo: data.quotation_no };
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const quotationNo = await nextQuotationNo(input.branch);
    const { data, error } = await supabaseAdmin
      .from("cc_quotations")
      .insert({ ...fields, branch: input.branch, quotation_no: quotationNo, created_by: user.id })
      .select("id, quotation_no")
      .single();
    if (!error) {
      revalidatePath("/quotation");
      return { id: data.id, quotationNo: data.quotation_no };
    }
    if (error.code !== "23505") return { error: error.message };
  }
  return { error: "Couldn't get a quotation number — please try saving again." };
}

export async function deleteQuotationAction(id: string): Promise<{ error: string } | { ok: true }> {
  const user = await requireApproved();
  const { data: existing } = await supabaseAdmin.from("cc_quotations").select("branch").eq("id", id).maybeSingle();
  if (!existing) return { ok: true };
  assertCanEditBranch(user, existing.branch as Branch);
  const { error } = await supabaseAdmin.from("cc_quotations").delete().eq("id", id);
  if (error) return { error: error.message };
  revalidatePath("/quotation");
  return { ok: true };
}
