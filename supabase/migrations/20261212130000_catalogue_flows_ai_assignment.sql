-- Brunei WhatsApp SaaS — commerce layer (Phase 1 MVP)
-- Catalogue + WhatsApp Flow submissions + AI interaction log + shared-inbox
-- assignment audit, on top of OpenBSP (docs/PROJECT-SCOPE.md §3, §5–§7).
--
-- Apply AFTER 20261212120000_brunei_orders.sql (and all OpenBSP migrations):
--   1. Local dev : copy this file into open-bsp-api/supabase/migrations/
--                  (keep the timestamp prefix) and run your normal
--                  Supabase migration flow (`supabase db push` / GitHub
--                  integration deploy).
--   2. Existing  : run in the Supabase SQL editor of the OpenBSP project.
--
-- Design notes:
-- * Money is integer BND cents ("sen"). Never float.
-- * Same identity model as the orders migration: contact_address text,
--   conversation_id nullable, RLS via private.get_authorized_orgs(role).
-- * ai_interactions and assignment_events are append-only audit tables
--   (member read/create policies only — no update/delete), mirroring
--   order_events. The future government edition builds on this trail.
-- * Payload shape rules that the Flow endpoint owns in TS are mirrored as
--   DB checks where cheap (order items non-empty, feedback rating 1–5).

-- ── Catalogue (§3 #5) ────────────────────────────────────────────────────────
-- Tenant product master: the single source of price/stock truth for AI
-- answers, upsell pairings and order-Flow item selection. Photos are stored
-- media URLs (never base64); `variants`/`pairings` are jsonb arrays whose
-- element shapes are owned by commerce-ui/src/catalogue.ts.

create table public.products (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  sku text,
  name text not null,
  name_ms text,
  description text,
  category text not null default '',
  price_cents integer not null check (price_cents >= 0),
  currency text not null default 'BND',
  -- [{ "id": "v45", "label": "Bidang 45", "price_cents": 1800 }]
  variants jsonb not null default '[]'::jsonb,
  stock_status text not null default 'in_stock'
    check (stock_status in ('in_stock', 'low_stock', 'out_of_stock')),
  stock_qty integer check (stock_qty is null or stock_qty >= 0),
  -- Product ids (uuid as text) this item is paired with for upsell prompts.
  pairings jsonb not null default '[]'::jsonb,
  image_url text,
  active boolean not null default true,
  extra jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, sku)
);

-- ── WhatsApp Flow submissions (§3 #4) ────────────────────────────────────────
-- One row per completed Flow (order / booking / quote / feedback). The full
-- typed payload lives in `payload` (shape: commerce-ui/src/flows.ts); an
-- order submission additionally becomes a public.orders row via the app.

create table public.flow_submissions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  conversation_id uuid references public.conversations (id) on delete set null,
  contact_address text,
  kind text not null
    check (kind in ('order', 'booking', 'quote', 'feedback')),
  payload jsonb not null,
  status text not null default 'new'
    check (status in ('new', 'actioned', 'closed')),
  submitted_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  check (
    kind <> 'order'
    or coalesce(jsonb_array_length(payload -> 'items'), 0) >= 1
  ),
  check (
    kind <> 'feedback'
    or coalesce(payload ->> 'rating', '') ~ '^[1-5]$'
  )
);

-- ── AI interaction log (§7) ──────────────────────────────────────────────────
-- Every AI-proposed answer, sent or escalated: question, answer, sources,
-- confidence, language, escalation reasons and cost. Staff corrections read
-- from this log to improve the tenant knowledge base.

create table public.ai_interactions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  conversation_id uuid references public.conversations (id) on delete set null,
  contact_address text,
  intent text
    check (intent in (
      'faq', 'price', 'stock', 'booking', 'order',
      'complaint', 'payment', 'human_request', 'other'
    )),
  action text
    check (action in (
      'answer', 'set_price', 'confirm_payment',
      'promise_discount', 'promise_timeline'
    )),
  question text,
  answer text,
  sources jsonb not null default '[]'::jsonb,
  confidence numeric(5, 4) check (confidence is null or (confidence >= 0 and confidence <= 1)),
  language text check (language in ('ms', 'en', 'mixed')),
  escalated boolean not null default false,
  escalation_reasons jsonb not null default '[]'::jsonb,
  ai_cost_cents integer check (ai_cost_cents is null or ai_cost_cents >= 0),
  created_at timestamptz not null default now()
);

-- ── Shared-inbox assignment (§6) ─────────────────────────────────────────────
-- Current owner lives on the conversation (additive columns, upstream-safe);
-- every assignment change is appended to assignment_events. Staff ids are
-- auth user uuids, stored without FK: membership shape is upstream-internal
-- and the app validates membership through OpenBSP's own tables.

alter table public.conversations
  add column if not exists assigned_to uuid,
  add column if not exists assigned_at timestamptz;

create table public.assignment_events (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  -- 'system' (auto-assign) | 'customer' | auth.users.id as text
  actor text not null default 'system',
  -- 'assigned' | 'claimed' | 'handed_off' | 'unassigned' | 'override' | 'sla_breach'
  event text not null,
  from_staff uuid,
  to_staff uuid,
  note text,
  created_at timestamptz not null default now()
);

-- Indexes ─────────────────────────────────────────────────────────────────────

create index products_org_active_idx on public.products (organization_id, active, category);
create index flow_submissions_org_kind_idx on public.flow_submissions (organization_id, kind, submitted_at desc);
create index flow_submissions_conversation_idx on public.flow_submissions (conversation_id);
create index ai_interactions_org_created_idx on public.ai_interactions (organization_id, created_at desc);
create index ai_interactions_escalated_idx on public.ai_interactions (organization_id, created_at desc) where escalated;
create index assignment_events_conversation_idx on public.assignment_events (conversation_id, created_at);
-- The unassigned pool (§6): oldest-first queue per organisation.
create index conversations_pool_idx on public.conversations (organization_id, created_at) where assigned_to is null;

-- RLS ─────────────────────────────────────────────────────────────────────────

alter table public.products enable row level security;
alter table public.flow_submissions enable row level security;
alter table public.ai_interactions enable row level security;
alter table public.assignment_events enable row level security;

create policy "members can read their org products"
  on public.products for select to authenticated
  using (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

create policy "members can create their org products"
  on public.products for insert to authenticated
  with check (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

create policy "members can update their org products"
  on public.products for update to authenticated
  using (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))))
  with check (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

create policy "members can read their org flow submissions"
  on public.flow_submissions for select to authenticated
  using (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

create policy "members can create their org flow submissions"
  on public.flow_submissions for insert to authenticated
  with check (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

create policy "members can update their org flow submissions"
  on public.flow_submissions for update to authenticated
  using (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))))
  with check (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

create policy "members can read their org ai interactions"
  on public.ai_interactions for select to authenticated
  using (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

create policy "members can create their org ai interactions"
  on public.ai_interactions for insert to authenticated
  with check (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

create policy "members can read their org assignment events"
  on public.assignment_events for select to authenticated
  using (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

create policy "members can create their org assignment events"
  on public.assignment_events for insert to authenticated
  with check (organization_id = ANY (ARRAY (SELECT private.get_authorized_orgs('member'::public.role))));

comment on table public.products is
  'Tenant catalogue: price/stock source of truth for AI answers, upsell pairings and order Flows. Money integer BND cents; variants/pairings shapes match commerce-ui/src/catalogue.ts.';
comment on table public.flow_submissions is
  'Completed WhatsApp Flow forms (order/booking/quote/feedback). Payload shape matches commerce-ui/src/flows.ts; order submissions also create public.orders rows.';
comment on table public.ai_interactions is
  'Append-only log of AI answering: question, answer, sources, confidence, escalation reasons, cost. Feeds the correction queue (§7).';
comment on table public.assignment_events is
  'Append-only audit of shared-inbox assignment changes (§6). Current owner is conversations.assigned_to; this table is the history.';
