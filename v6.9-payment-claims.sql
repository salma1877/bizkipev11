-- BizKipe v6.9: "I've paid" notices on invoice links, confirmed by the business owner.
-- Run after v4.4-customer-billing-portal.sql. Safe to run more than once.
-- BizKipe does not touch the money. The client pays the owner's own M-Pesa Paybill, Till or phone,
-- then sends the M-Pesa code. The owner checks their M-Pesa message and confirms with one tap.
create extension if not exists pgcrypto;

create table if not exists public.bizkipe_payment_claims (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  saved_document_id uuid not null references public.saved_documents(id) on delete cascade,
  amount numeric(12,2) not null check (amount > 0),
  mpesa_code text not null check (mpesa_code ~ '^[A-Z0-9]{8,12}$'),
  payer_name text not null default '' check (length(payer_name) <= 80),
  payer_phone text not null default '' check (length(payer_phone) <= 20),
  status text not null default 'pending' check (status in ('pending','confirmed','rejected')),
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create unique index if not exists bizkipe_payment_claims_code_unique on public.bizkipe_payment_claims(user_id, mpesa_code);
create index if not exists bizkipe_payment_claims_owner_idx on public.bizkipe_payment_claims(user_id, status, created_at desc);
create index if not exists bizkipe_payment_claims_doc_idx on public.bizkipe_payment_claims(saved_document_id, status);

alter table public.bizkipe_payment_claims enable row level security;
drop policy if exists "Owners read own payment notices" on public.bizkipe_payment_claims;
create policy "Owners read own payment notices" on public.bizkipe_payment_claims
  for select to authenticated using (auth.uid() = user_id);
revoke all on public.bizkipe_payment_claims from anon, authenticated;
grant select on public.bizkipe_payment_claims to authenticated;

-- The public invoice now also returns the owner's M-Pesa pay details and whether a notice is waiting.
create or replace function public.bizkipe_public_invoice(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $body$
declare
  s public.bizkipe_invoice_shares%rowtype;
  d public.saved_documents%rowtype;
  paid numeric(12,2);
  ledger_paid numeric(14,2);
  pending_amt numeric(14,2);
  result jsonb;
begin
  if p_token is null or length(p_token) < 40 or length(p_token) > 128 then
    return jsonb_build_object('ok',false,'message','This invoice link is invalid or unavailable.');
  end if;
  select * into s from public.bizkipe_invoice_shares
    where token_hash = encode(digest(p_token,'sha256'),'hex')
      and revoked_at is null and (expires_at is null or expires_at > now());
  if not found then
    return jsonb_build_object('ok',false,'message','This invoice link has expired or is no longer available.');
  end if;
  select * into d from public.saved_documents
    where id=s.saved_document_id and user_id=s.user_id and doc_type='invoice';
  if not found then return jsonb_build_object('ok',false,'message','Invoice unavailable.'); end if;
  select coalesce(sum(amount),0) into paid from public.document_payments
    where saved_document_id=d.id and user_id=d.user_id;
  -- Payments recorded in the Financial dashboard also count (the larger figure is used, never both).
  select coalesce(sum(amount_received),0) into ledger_paid from public.bizkipe_financial_entries
    where source_document_id=d.id and user_id=d.user_id and entry_type='sale';
  paid := greatest(paid, ledger_paid);
  select coalesce(sum(amount),0) into pending_amt from public.bizkipe_payment_claims
    where saved_document_id=d.id and user_id=d.user_id and status='pending';
  update public.bizkipe_invoice_shares set view_count=view_count+1,last_viewed_at=now() where id=s.id;
  result := jsonb_build_object(
    'ok',true,
    'invoice',jsonb_build_object(
      'document_number',d.document_number,'title',d.title,'client_name',d.client_name,
      'client_email',d.client_email,'issue_date',d.issue_date,'due_date',d.due_date,
      'currency',d.currency,'subtotal',d.subtotal,'discount',d.discount,
      'tax_rate',d.tax_rate,'total',d.total,'status',d.status,
      'items',coalesce(d.document_data->'items','[]'::jsonb),
      'business_name',coalesce(d.document_data->>'businessName','BizKipe business'),
      'business_address',coalesce(d.document_data->>'businessAddress',''),
      'business_email',coalesce(d.document_data->>'businessEmail',''),
      'business_phone',coalesce(d.document_data->>'businessPhone',''),
      'notes',coalesce(d.document_data->>'notes',''),
      'pay_method',coalesce(d.document_data->>'payMethod',''),
      'pay_number',left(coalesce(d.document_data->>'payNumber',''),20),
      'pay_account',left(coalesce(d.document_data->>'payAccount',''),40),
      'pending_claim_amount',pending_amt,
      'amount_paid',paid,'balance',greatest(0,d.total-paid),
      'payment_state',case when paid >= d.total and d.total > 0 then 'paid' when paid > 0 then 'partially paid' when d.due_date < (now() at time zone 'Africa/Nairobi')::date then 'overdue' else 'unpaid' end
    )
  );
  return result;
end;
$body$;
revoke all on function public.bizkipe_public_invoice(text) from public;
grant execute on function public.bizkipe_public_invoice(text) to anon, authenticated;

-- A client sends an "I've paid" notice from the invoice link. It never changes the balance.
create or replace function public.bizkipe_submit_payment_claim(p_token text, p_amount numeric, p_code text, p_name text, p_phone text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $body$
declare
  s public.bizkipe_invoice_shares%rowtype;
  d public.saved_documents%rowtype;
  paid numeric(14,2);
  bal numeric(14,2);
  code text;
  nm text;
  ph text;
  pend integer;
  amt numeric(12,2);
begin
  if p_token is null or length(p_token) < 40 or length(p_token) > 128 then
    return jsonb_build_object('ok',false,'message','This invoice link is invalid or unavailable.');
  end if;
  select * into s from public.bizkipe_invoice_shares
    where token_hash = encode(digest(p_token,'sha256'),'hex')
      and revoked_at is null and (expires_at is null or expires_at > now());
  if not found then
    return jsonb_build_object('ok',false,'message','This invoice link has expired or is no longer available.');
  end if;
  select * into d from public.saved_documents
    where id=s.saved_document_id and user_id=s.user_id and doc_type='invoice';
  if not found then return jsonb_build_object('ok',false,'message','Invoice unavailable.'); end if;
  code := upper(regexp_replace(coalesce(p_code,''),'\s','','g'));
  if code !~ '^[A-Z0-9]{8,12}$' then
    return jsonb_build_object('ok',false,'message','Enter the M-Pesa confirmation code from your payment message, for example SGH7K2XYZ1.');
  end if;
  nm := left(btrim(regexp_replace(coalesce(p_name,''),'[<>]','','g')),80);
  if nm = '' then return jsonb_build_object('ok',false,'message','Enter the name you paid with.'); end if;
  ph := left(regexp_replace(coalesce(p_phone,''),'[^0-9+]','','g'),20);
  select coalesce(sum(amount),0) into paid from public.document_payments
    where saved_document_id=d.id and user_id=d.user_id;
  bal := greatest(0, d.total - paid);
  if bal <= 0 then return jsonb_build_object('ok',false,'message','This invoice is already fully paid.'); end if;
  if p_amount is null or p_amount <= 0 or p_amount > bal + 0.005 then
    return jsonb_build_object('ok',false,'message','Enter the amount you paid. It cannot be more than the balance.');
  end if;
  amt := round(p_amount,2);
  select count(*) into pend from public.bizkipe_payment_claims
    where saved_document_id=d.id and status='pending';
  if pend >= 5 then
    return jsonb_build_object('ok',false,'message','Several payment notices are already waiting for this invoice. Please contact the business directly.');
  end if;
  begin
    insert into public.bizkipe_payment_claims(user_id,saved_document_id,amount,mpesa_code,payer_name,payer_phone)
      values (d.user_id,d.id,amt,code,nm,ph);
  exception when unique_violation then
    return jsonb_build_object('ok',false,'message','That M-Pesa code has already been sent to this business.');
  end;
  return jsonb_build_object('ok',true,'message','Thank you. The business has been told and will confirm your payment.');
end;
$body$;
revoke all on function public.bizkipe_submit_payment_claim(text,numeric,text,text,text) from public;
grant execute on function public.bizkipe_submit_payment_claim(text,numeric,text,text,text) to anon, authenticated;

-- The signed-in owner confirms (records the payment) or rejects a notice, in one safe step.
create or replace function public.bizkipe_resolve_payment_claim(p_claim_id uuid, p_action text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $body$
declare
  c public.bizkipe_payment_claims%rowtype;
  d public.saved_documents%rowtype;
  paid numeric(14,2);
begin
  if auth.uid() is null then return jsonb_build_object('ok',false,'message','Please sign in again.'); end if;
  if p_action is null or p_action not in ('confirm','reject') then
    return jsonb_build_object('ok',false,'message','Unknown action.');
  end if;
  select * into c from public.bizkipe_payment_claims where id=p_claim_id and user_id=auth.uid() for update;
  if not found then return jsonb_build_object('ok',false,'message','Payment notice not found.'); end if;
  if c.status <> 'pending' then return jsonb_build_object('ok',false,'message','This notice was already handled.'); end if;
  if p_action = 'reject' then
    update public.bizkipe_payment_claims set status='rejected', resolved_at=now() where id=c.id;
    return jsonb_build_object('ok',true,'message','Notice dismissed. No payment was recorded.');
  end if;
  select * into d from public.saved_documents where id=c.saved_document_id and user_id=auth.uid();
  if not found then return jsonb_build_object('ok',false,'message','Invoice not found.'); end if;
  select coalesce(sum(amount),0) into paid from public.document_payments
    where saved_document_id=d.id and user_id=auth.uid();
  if c.amount > greatest(0, d.total - paid) + 0.005 then
    return jsonb_build_object('ok',false,'message','This amount is more than the balance now due. Dismiss it, or record the payment yourself.');
  end if;
  insert into public.document_payments(user_id,saved_document_id,amount,paid_on,method,reference)
    values (auth.uid(),d.id,c.amount,(now() at time zone 'Africa/Nairobi')::date,'M-Pesa',c.mpesa_code);
  paid := paid + c.amount;
  if paid >= d.total - 0.005 then
    update public.saved_documents set status='paid', updated_at=now() where id=d.id and user_id=auth.uid();
  end if;
  update public.bizkipe_payment_claims set status='confirmed', resolved_at=now() where id=c.id;
  return jsonb_build_object('ok',true,'message','Payment recorded.');
end;
$body$;
revoke all on function public.bizkipe_resolve_payment_claim(uuid,text) from public;
grant execute on function public.bizkipe_resolve_payment_claim(uuid,text) to authenticated;
