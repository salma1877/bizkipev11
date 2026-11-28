-- BizKipe v6.7: site announcement banner + feedback/messages inbox
-- Both tables are private: only the server (service role) can read or write them.

create table if not exists public.site_announcement (
  id int primary key check (id = 1),
  message text not null default '' check (char_length(message) <= 200),
  level text not null default 'info' check (level in ('info','success','warning')),
  link_url text not null default '' check (char_length(link_url) <= 300),
  link_label text not null default '' check (char_length(link_label) <= 40),
  active boolean not null default false,
  ends_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.feedback_messages (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  kind text not null default 'feedback' check (kind in ('feedback','bug','question','idea')),
  message text not null check (char_length(message) between 5 and 2000),
  contact text not null default '' check (char_length(contact) <= 120),
  page text not null default '/' check (char_length(page) <= 80),
  status text not null default 'new' check (status in ('new','read','replied','archived')),
  ip_hash text not null default '' check (char_length(ip_hash) <= 64)
);

create index if not exists feedback_messages_created_idx on public.feedback_messages (created_at desc);
create index if not exists feedback_messages_status_idx on public.feedback_messages (status, created_at desc);

alter table public.site_announcement enable row level security;
alter table public.feedback_messages enable row level security;
revoke all on public.site_announcement from anon, authenticated;
revoke all on public.feedback_messages from anon, authenticated;
