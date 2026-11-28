-- Orçamentos Auto 3.10 — manter o Supabase ativo
-- Supabase: SQL Editor → New query → colar tudo → Run. Pode ser corrido mais de uma vez.

-- Uma tarefa diária no GitHub (Actions → "Manter Supabase ativo") chama manter_ativo(),
-- que escreve a hora na base de dados. Só mexe nesta tabela de uma linha.
create table if not exists public.atividade (
  id     int primary key default 1 check (id = 1),
  em     timestamptz not null default now(),
  vezes  bigint not null default 0
);
insert into public.atividade (id) values (1) on conflict (id) do nothing;
alter table public.atividade enable row level security;
drop policy if exists "admin vê atividade" on public.atividade;
create policy "admin vê atividade" on public.atividade for select to authenticated using (public.e_admin());
grant select on public.atividade to authenticated;
revoke all on public.atividade from anon;

create or replace function public.manter_ativo() returns timestamptz
language sql volatile security definer set search_path = public as $$
  update atividade set em = now(), vezes = vezes + 1 where id = 1 returning em;
$$;
revoke all on function public.manter_ativo() from public;
grant execute on function public.manter_ativo() to anon, authenticated;
