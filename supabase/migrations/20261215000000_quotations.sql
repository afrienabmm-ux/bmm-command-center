-- Quotations ("Cost for Repairs") that a branch PIC prepares for a customer
-- before work starts, printed or saved as PDF from the Quotation page.
-- Items are kept as a JSON list of { description, unitPrice, quantity } so
-- a quotation reprints exactly as it was given.
create table if not exists public.cc_quotations (
  id uuid primary key default gen_random_uuid(),
  branch text not null,
  quotation_no text not null unique,
  model text,
  plate_no text,
  customer_name text,
  customer_phone text,
  items jsonb not null default '[]'::jsonb,
  total numeric(12,2) not null default 0,
  prepared_by text,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists cc_quotations_branch_created_idx on public.cc_quotations (branch, created_at desc);

-- Same as every other cc_ table: RLS on, no policies; the app reads and
-- writes server-side with the service role only.
alter table public.cc_quotations enable row level security;
