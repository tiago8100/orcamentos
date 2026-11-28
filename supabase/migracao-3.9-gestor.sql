-- Orçamentos Auto 3.9 — novo perfil "Gestor" (aprova, paga e reabre; não gere utilizadores)
-- Supabase: SQL Editor → New query → colar tudo → Run. Pode ser corrido mais de uma vez.

alter table public.perfis drop constraint if exists perfis_papel_check;
alter table public.perfis add constraint perfis_papel_check check (papel in ('admin','gestor','utilizador'));

-- Gere orçamentos (aprova, paga, reabre, vê tudo)? → administrador ou gestor
create or replace function public.e_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from perfis where id = auth.uid() and papel in ('admin','gestor'));
$$;

-- Gere utilizadores e perfis? → só administrador
create or replace function public.e_admin_total() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from perfis where id = auth.uid() and papel = 'admin');
$$;

create or replace function public.perfis_regras() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.papel is distinct from old.papel and not e_admin_total() then
    raise exception 'Só um administrador pode mudar perfis.';
  end if;
  if new.id <> old.id or new.email is distinct from old.email then
    raise exception 'Alteração não permitida.';
  end if;
  return new;
end $$;

drop policy if exists "alterar perfis" on public.perfis;
create policy "alterar perfis" on public.perfis for update to authenticated
  using (id = auth.uid() or e_admin_total()) with check (id = auth.uid() or e_admin_total());
