-- Brunei template notifications (PROJECT-SCOPE criterion 6): order status
-- changes notify the customer on WhatsApp via utility templates.
--   status -> 'awaiting_payment'                       : payment_instructions
--     ({{1}} name, {{2}} reference, {{3}} total "BND 25.00")
--   status -> preparing / ready / completed / cancelled: order_status_update
--     ({{1}} name, {{2}} reference, {{3}} status words)
--
-- Fail-safe by design: any failure (template still in Meta review, no local
-- approved copy, no connected WhatsApp address, unusable phone) only raises
-- a NOTICE — the order update itself always succeeds. The render trigger
-- validates the template at message insert; after Meta approval the org's
-- template copy must be resynced (PUT /functions/v1/whatsapp-management/
-- templates, or the UI templates page) before sends go through.

create function public.notify_order_template() returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  _org_address text;
  _phone text;
  _name text;
  _template text;
  _params jsonb;
  _label text;
begin
  if new.status is not distinct from old.status then
    return new;
  end if;

  if new.status not in (
    'awaiting_payment', 'preparing', 'ready', 'completed', 'cancelled'
  ) then
    return new;
  end if;

  -- Customer phone digits-only (WhatsApp `to` format); skip silently when
  -- the order carries no usable number (phone orders without a chat).
  _phone := regexp_replace(coalesce(new.contact_address, ''), '[^0-9]', '', 'g');
  if length(_phone) < 7 then
    return new;
  end if;

  select a.address into _org_address
  from public.organizations_addresses a
  where a.organization_id = new.organization_id
    and a.service = 'whatsapp'
    and a.status = 'connected'
  limit 1;
  if _org_address is null then
    return new;
  end if;

  select coalesce(
    nullif(c.extra#>>'{synced,name}', ''),
    nullif(c.extra->>'name', ''),
    'there'
  ) into _name
  from public.contacts_addresses c
  where c.organization_id = new.organization_id
    and c.service = 'whatsapp'
    and c.address in (new.contact_address, _phone, '+' || _phone)
  limit 1;
  _name := coalesce(_name, 'there');

  if new.status = 'awaiting_payment' then
    _template := 'payment_instructions';
    _params := jsonb_build_array(
      jsonb_build_object('type', 'text', 'text', _name),
      jsonb_build_object('type', 'text', 'text', new.reference),
      jsonb_build_object(
        'type', 'text',
        'text', 'BND ' || to_char(new.total_cents / 100.0, 'FM999990.00')
      )
    );
  else
    _template := 'order_status_update';
    _label := case new.status
      when 'preparing' then 'preparing'
      when 'ready' then case
        when new.fulfilment = 'delivery' then 'out for delivery'
        else 'ready for pickup'
      end
      when 'completed' then 'completed'
      when 'cancelled' then 'cancelled'
    end;
    _params := jsonb_build_array(
      jsonb_build_object('type', 'text', 'text', _name),
      jsonb_build_object('type', 'text', 'text', new.reference),
      jsonb_build_object('type', 'text', 'text', _label)
    );
  end if;

  begin
    insert into public.messages (
      organization_id, organization_address, conversation_address,
      service, content, sender_address
    )
    values (
      new.organization_id, _org_address, _phone, 'whatsapp',
      jsonb_build_object(
        'version', '1', 'type', 'data', 'kind', 'template',
        'data', jsonb_build_object(
          'name', _template,
          'language', jsonb_build_object('code', 'en_US'),
          'components', jsonb_build_array(jsonb_build_object(
            'type', 'body', 'parameters', _params
          ))
        )
      ),
      null
    );
  exception when others then
    raise notice 'order template notification skipped for % (%): %',
      new.reference, _template, sqlerrm;
  end;

  return new;
end;
$$;

create trigger notify_order_template
after update of status on public.orders
for each row execute function public.notify_order_template();
