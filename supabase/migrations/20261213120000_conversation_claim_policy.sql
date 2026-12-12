-- Brunei shared inbox (§6): claiming a pool conversation updates
-- conversations.assigned_to / assigned_at, but upstream's only UPDATE
-- policy on conversations covers service = 'local' internal chats
-- (05-03_conversations_rls.sql). External-service conversations
-- (whatsapp/instagram/...) therefore matched 0 rows under RLS and the
-- claim silently no-opped. Org members get UPDATE on their org's
-- external-service conversations; the claim hook additionally filters
-- assigned_to is null, and every change lands in assignment_events.

create policy "members can update their orgs external conversations"
on public.conversations
for update
to authenticated
using (
  organization_id = any (array(
    select private.get_authorized_orgs('member'::public.role)
  ))
  and service <> 'local'::public.service
)
with check (
  organization_id = any (array(
    select private.get_authorized_orgs('member'::public.role)
  ))
  and service <> 'local'::public.service
);
