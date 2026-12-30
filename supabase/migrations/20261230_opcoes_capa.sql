-- Opções de capa (carrossel) ou de arte (post de feed): o DA sobe várias versões e o Rapha escolhe uma.
-- As opções ficam em cover_options, separadas de asset_paths. asset_paths só recebe a escolhida,
-- porque é o que a função "cliente" assina e o que "publicar" posta: uma opção não escolhida nunca sai daqui.
-- Substitui is_options/reduce_arte_options, que apagava as outras e não servia para carrossel.
-- As duas ficam no banco sem uso para não quebrar aba antiga aberta; dá para remover depois.

alter table public.versions
  add column if not exists cover_options text[] not null default '{}',
  add column if not exists cover_choice text;

alter table public.versions drop constraint if exists versions_cover_regras;
alter table public.versions add constraint versions_cover_regras check (
  (cardinality(cover_options) = 0 and cover_choice is null)
  or (stage = 'arte' and cardinality(cover_options) between 2 and 5
      and (cover_choice is null or cover_choice = any (cover_options)))
);

comment on column public.versions.cover_options is
  'Versões alternativas da capa (carrossel) ou da arte (post de feed). Vazio quando só há uma. Internas: o cliente nunca recebe.';
comment on column public.versions.cover_choice is
  'Opção escolhida pelo admin. Enquanto for null, asset_paths tem só as demais lâminas (ou nada) e a versão não vai ao cliente.';

create or replace function public.guard_cover()
returns trigger language plpgsql set search_path = public as $$
begin
  if cardinality(new.cover_options) = 0 then return new; end if;
  -- A escolha é sempre um passo do admin (choose_cover), nunca vem pronta no upload
  if tg_op = 'INSERT' then
    new.cover_choice := null;
    if new.asset_paths && new.cover_options then
      raise exception 'As opções de capa não podem estar também nas lâminas.';
    end if;
  end if;
  if new.sent and new.cover_choice is null then
    raise exception 'Escolha qual versão vai para o cliente antes de enviar.';
  end if;
  return new;
end $$;
revoke all on function public.guard_cover() from public, anon, authenticated;
drop trigger if exists versions_guard_cover on public.versions;
create trigger versions_guard_cover before insert or update on public.versions
  for each row execute function public.guard_cover();

-- Admin marca (ou troca) a opção. Vale até enviar ao cliente.
create or replace function public.choose_cover(p_version uuid, p_path text)
returns void language plpgsql security definer set search_path = public as $$
declare v public.versions;
begin
  if public.is_admin() is not true then raise exception 'forbidden'; end if;
  select * into v from public.versions where id = p_version for update;
  if not found or v.stage <> 'arte' or cardinality(v.cover_options) = 0 then
    raise exception 'Esta versão não tem opções para escolher.';
  end if;
  if v.sent then raise exception 'Esta versão já foi ao cliente. Tire da aprovação antes de trocar.'; end if;
  if p_path is null or not (p_path = any (v.cover_options)) then raise exception 'Essa opção não pertence a esta versão.'; end if;
  update public.versions set
    cover_choice = p_path,
    asset_paths = array[p_path] || case when v.cover_choice is null then v.asset_paths else v.asset_paths[2:] end
  where id = p_version;
end $$;
revoke all on function public.choose_cover(uuid, text) from public, anon;
grant execute on function public.choose_cover(uuid, text) to authenticated;
