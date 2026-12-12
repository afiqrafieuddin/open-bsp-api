-- Brunei WhatsApp SaaS — commerce layer (Phase 1 MVP)
-- Order pipeline + bank-transfer payment-proof tracking on top of OpenBSP.
--
-- Apply AFTER all OpenBSP migrations (open-bsp-api/supabase/migrations/*):
--   1. Local dev : copy this file into open-bsp-api/supabase/migrations/
--                  (keep the timestamp prefix) and run your normal
--                  Supabase migration flow (`supabase db push` / GitHub
--                  integration deploy).
--   2. Existing  : run in the Supabase SQL editor of the OpenBSP project.
--
-- Design notes:
-- * Money is integer BND cents ("sen"). Never float, never MYR/SGD here.
-- * Identity follows OpenBSP's address model: customers are addressed by
--   text address (phone / social handle), so contact is stored as
--   contact_address text, not a fragile FK into the reworked contacts schema.
-- * conversation_id is nullable: an order can exist before/without a chat
--   (phone orders), and survives conversation deletion as history.
-- * RLS uses OpenBSP's current helper: private.get_authorized_orgs(role).

create table public.orders (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  conversation_id uuid references public.conversations (id) on delete set null,
  contact_address text,
  reference text not null,
  status text not null default 'enquiry'
    check (status in (
      'enquiry',          -- customer asked; not yet a confirmed order
      'confirmed',        -- seller confirmed items + price
      'awaiting_payment', -- waiting for bank-transfer proof / COD agreement
      'preparing',        -- payment verified (or COD), seller preparing
      'ready',            -- ready for pickup / out with runner
      'completed',
      'cancelled'
    )),
  payment_status text not null default 'unpaid'
    check (payment_status in (
      'unpaid',
      'awaiting_proof',   -- customer says paid; proof not checked yet
      'proof_rejected',   -- proof received but rejected (blurry / wrong amount)
      'verified',         -- seller verified the transfer
      'cod'               -- pay on collection / delivery, no transfer proof
    )),
  fulfilment text not null default 'pickup'
    check (fulfilment in ('pickup', 'delivery')),
  -- [{ "name": "Nasi Katok Ayam", "qty": 2, "unit_price_cents": 350 }]
  items jsonb not null default '[]'::jsonb,
  total_cents integer not null default 0 check (total_cents >= 0),
  currency text not null default 'BND',
  -- Bank-transfer screenshot proof (Brunei habit). The image itself stays
  -- as a WhatsApp message; this points at the message that carried it.
  payment_proof_message_id text,
  payment_proof_at timestamptz,
  payment_verified_at timestamptz,
  payment_note text,
  notes text,
  extra jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, reference)
);

create table public.order_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  order_id uuid not null references public.orders (id) on delete cascade,
  -- 'system' | 'customer' | auth.users.id as text
  actor text not null default 'system',
  event text not null,
  from_status text,
  to_status text,
  from_payment_status text,
  to_payment_status text,
  note text,
  created_at timestamptz not null default now()
);

create index orders_org_status_idx on public.orders (organization_id, status);
create index orders_conversation_idx on public.orders (conversation_id);
create index orders_org_created_idx on public.orders (organization_id, created_at desc);
create index order_events_order_idx on public.order_events (order_id, created_at);

alter table public.orders enable row level security;
alter table public.order_events enable row level security;

create policy "members can read their org orders"
  on public.orders for select to authenticated
  using (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

create policy "members can create their org orders"
  on public.orders for insert to authenticated
  with check (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

create policy "members can update their org orders"
  on public.orders for update to authenticated
  using (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))))
  with check (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

create policy "members can read their org order events"
  on public.order_events for select to authenticated
  using (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

create policy "members can create their org order events"
  on public.order_events for insert to authenticated
  with check (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

comment on table public.orders is
  'Brunei chat-checkout orders: pipeline status + bank-transfer payment proof. App sets updated_at and reference (e.g. BN-202612-0001); total_cents = sum(items.qty * unit_price_cents).';
comment on table public.order_events is
  'Append-only audit trail for order and payment-status changes (owner + future government-edition accountability).';
