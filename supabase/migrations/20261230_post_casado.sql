-- Post casado: o Stories vive dentro do card do feed (posts.parent_id), com aprovação própria e horário
-- contado do feed. Stories com interação (enquete, link, pergunta) nunca sai pelo sistema: a API da Meta
-- não aceita figurinhas, então ele fica em 'manual' até alguém postar pelo celular.
-- Também: aprovou tarde, o post sai 1h depois do ok (próxima meia hora, até 20h, 3h entre posts de feed).

-- ---------- Colunas ----------
alter table public.posts
  add column if not exists parent_id uuid references public.posts(id) on delete cascade,
  add column if not exists story_offset int,           -- minutos depois do feed: 0, 60 ou 120
  add column if not exists story_at timestamptz,       -- "Outra data": horário fixo, no lugar do offset
  add column if not exists interactive boolean not null default false,
  add column if not exists sticker_kind text,
  add column if not exists sticker_detail text,
  add column if not exists planned_time time;          -- horário do feed escolhido antes da aprovação

alter table public.posts drop constraint if exists posts_publish_status_check;
alter table public.posts add constraint posts_publish_status_check
  check (publish_status in ('agendado', 'manual', 'publicando', 'publicado', 'erro'));
alter table public.posts drop constraint if exists posts_story_regras;
alter table public.posts add constraint posts_story_regras check (
  case when parent_id is null then story_offset is null and story_at is null
  else format = 'stories' and parent_id <> id and num_nonnulls(story_offset, story_at) = 1 end
  and (story_offset is null or story_offset in (0, 60, 120)));
alter table public.posts drop constraint if exists posts_interacao_regras;
alter table public.posts add constraint posts_interacao_regras check (
  (not interactive or format = 'stories')
  and (sticker_kind is null or sticker_kind in ('enquete', 'link', 'pergunta', 'outra'))
  and (sticker_detail is null or char_length(sticker_detail) <= 300));
-- Um Stories por card
create unique index if not exists posts_parent_unico on public.posts (parent_id) where parent_id is not null;

-- ---------- Peças pequenas ----------
-- Link do card: o do Stories é o do feed
create or replace function public.post_url(p_post uuid)
returns text language sql stable security definer set search_path = public as $$
  select 'kanban.html?mes=' || m.slug || '&post=' || coalesce(p.parent_id, p.id)
  from public.posts p join public.months m on m.id = p.month_id where p.id = p_post
$$;

create or replace function public.quando_br(p_at timestamptz)
returns text language sql stable set search_path = public as $$
  select to_char(p_at at time zone 'America/Sao_Paulo', 'DD/MM "às" HH24"h"MI')
$$;

-- 1h depois de agora, na próxima meia hora cheia
create or replace function public.hora_apos_ok()
returns timestamptz language sql stable set search_path = public as $$
  select to_timestamp(ceil(extract(epoch from now() + interval '1 hour') / 1800) * 1800)
$$;

-- Um aviso por assunto e post em cada transação (texto e arte aprovam juntos e disparam duas vezes)
create or replace function public.avisar(p_kind text, p_post uuid, p_title text, p_body text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.notifications where post_id = p_post and kind = p_kind and created_at = now()) then return; end if;
  insert into public.notifications (kind, post_id, title, body, url)
  values (p_kind, p_post, p_title, p_body, public.post_url(p_post));
end $$;

-- ---------- Regras da linha ----------
-- Roda depois das travas (ordem alfabética): 'agendado' e 'manual' sempre seguem o checkbox de interação.
create or replace function public.post_casado_linha()
returns trigger language plpgsql security definer set search_path = public as $$
declare pai public.posts;
begin
  if tg_op = 'UPDATE' and new.parent_id is distinct from old.parent_id then
    raise exception 'O Stories não muda de card';
  end if;
  if tg_op = 'INSERT' and new.parent_id is not null then
    select * into pai from public.posts where id = new.parent_id;
    if not found or pai.parent_id is not null or pai.format = 'stories' then
      raise exception 'O Stories precisa estar dentro de um post de feed';
    end if;
    new.month_id := pai.month_id; new.title := pai.title; new.editoria := pai.editoria;
    new.post_date := pai.post_date; new.assignee := pai.assignee; new.kind := pai.kind; new.sort := pai.sort;
  end if;
  if tg_op = 'UPDATE' and new.format = 'stories' and old.format <> 'stories'
     and exists (select 1 from public.posts where parent_id = new.id) then
    raise exception 'Este post tem um Stories dentro. Tire o Stories do card antes de mudar o formato.';
  end if;
  if not new.interactive then new.sticker_kind := null; new.sticker_detail := null; end if;
  if new.publish_status in ('agendado', 'manual') then
    if tg_op = 'UPDATE' and old.publish_status = 'manual' and old.interactive and not new.interactive
       and new.scheduled_at <= now() then
      raise exception 'O horário deste Stories já passou. Escolha outro horário antes de tirar a interação.';
    end if;
    new.publish_status := case when new.interactive then 'manual' else 'agendado' end;
  end if;
  return new;
end $$;
drop trigger if exists posts_z_casado on public.posts;
create trigger posts_z_casado before insert or update on public.posts
  for each row execute function public.post_casado_linha();

-- ---------- Agenda do Stories do card ----------
-- Conta do feed. Só agenda com a arte do Stories aprovada e o feed agendado (ou já publicado).
create or replace function public.agenda_stories(p_feed uuid, p_avisa boolean default false)
returns void language plpgsql security definer set search_path = public as $$
declare f public.posts; s public.posts; base timestamptz; at timestamptz; tz constant text := 'America/Sao_Paulo';
begin
  select * into f from public.posts where id = p_feed;
  select * into s from public.posts where parent_id = p_feed for update;
  if s.id is null or s.publish_status in ('publicando', 'publicado') then return; end if;
  perform set_config('garten.sys', 'on', true);
  if not f.scheduled and f.publish_status is distinct from 'publicado' then
    if s.scheduled then
      update public.posts set scheduled = false, scheduled_at = null, publish_status = null, publish_error = null where id = s.id;
    end if;
    return;
  end if;
  if not public.arte_approved(s.id) then return; end if;

  base := coalesce(f.scheduled_at, f.published_at);
  at := coalesce(s.story_at, base + make_interval(mins => s.story_offset));
  if at < base then at := base + interval '1 hour'; end if; -- nunca antes do feed
  if at < now() then
    at := public.hora_apos_ok();
    if (at at time zone tz)::date <> (now() at time zone tz)::date or (at at time zone tz)::time > '20:00' then
      perform public.avisar('data_passou', s.id, 'Stories aprovado, mas o horário passou',
        format('O Stories de "%s" foi aprovado tarde para sair hoje. Escolha um novo horário no card.', f.title));
      return;
    end if;
  end if;
  update public.posts set scheduled = true, scheduled_at = at, publish_status = 'agendado', publish_error = null
  where id = s.id;
  if p_avisa then
    perform public.avisar('agendado', s.id, case when s.interactive then 'Stories com horário marcado' else 'Stories agendado sozinho' end,
      format(case when s.interactive then 'O Stories de "%s" foi aprovado. O cliente posta em %s.'
                  else 'O Stories de "%s" foi aprovado e sai em %s.' end, f.title, public.quando_br(at)));
  end if;
end $$;

-- O feed mudou: o Stories acompanha
create or replace function public.stories_segue_feed()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if (new.title, new.editoria, new.post_date, new.month_id, new.assignee, new.kind)
     is distinct from (old.title, old.editoria, old.post_date, old.month_id, old.assignee, old.kind) then
    update public.posts set title = new.title, editoria = new.editoria, post_date = new.post_date,
      month_id = new.month_id, assignee = new.assignee, kind = new.kind where parent_id = new.id;
  end if;
  if (new.scheduled, new.scheduled_at) is distinct from (old.scheduled, old.scheduled_at)
     or (not new.scheduled and (new.publish_status = 'publicado') is distinct from (old.publish_status = 'publicado')) then
    perform public.agenda_stories(new.id);
  end if;
  return new;
end $$;
drop trigger if exists posts_stories_segue on public.posts;
create trigger posts_stories_segue after update on public.posts
  for each row when (new.parent_id is null and new.format <> 'stories') execute function public.stories_segue_feed();

-- ---------- Agendar sozinho no ok do cliente ----------
create or replace function public.auto_schedule_on_approval()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  p public.posts; s public.pub_settings; st public.posts; at timestamptz; ocupado timestamptz; mudou boolean := false;
  extra text := ''; tz constant text := 'America/Sao_Paulo'; hoje date := (now() at time zone 'America/Sao_Paulo')::date;
begin
  if new.status <> 'aprovado' or new.stage not in ('copy', 'arte') then return new; end if;
  -- Duas aprovações ao mesmo tempo não podem pegar o mesmo horário
  perform pg_advisory_xact_lock(hashtext('garten.agenda'));
  select * into p from public.posts where id = new.post_id for update;
  if not found or p.scheduled or p.publish_status in ('publicando', 'publicado') then return new; end if;
  if p.parent_id is not null then
    perform public.agenda_stories(p.parent_id, true);
    return new;
  end if;
  -- Post completo e aprovado?
  if not public.arte_approved(p.id) then return new; end if;
  if p.format is distinct from 'stories' and public.approved_caption(p.id) is null then return new; end if;

  select * into s from public.pub_settings limit 1;
  at := ((p.post_date + case when p.format = 'stories' then coalesce(p.planned_time, s.story_time)
                             else coalesce(p.planned_time, s.feed_time) end)::timestamp) at time zone tz;

  if p.post_date < hoje then
    perform public.avisar('data_passou', p.id, 'Aprovado, mas a data passou',
      format('"%s" foi aprovado, mas era para %s. Escolha uma nova data para agendar.', p.title, to_char(p.post_date, 'DD/MM')));
    return new;
  end if;
  -- Falta menos de 1h (ou já passou): conta a partir do ok
  if at < now() + interval '1 hour' then at := public.hora_apos_ok(); mudou := true; end if;

  -- Feed: 3h de distância de outro post do feed. Horário escolhido à mão é respeitado.
  if p.format is distinct from 'stories' and (mudou or p.planned_time is null) then
    loop
      select max(o.scheduled_at) into ocupado from public.posts o
      where o.id <> p.id and o.scheduled and o.format is distinct from 'stories'
        and abs(extract(epoch from (o.scheduled_at - at))) < 3 * 3600;
      exit when ocupado is null;
      at := ocupado + interval '3 hours'; mudou := true;
      if (at at time zone tz)::date <> p.post_date or (at at time zone tz)::time > '20:00' then
        perform public.avisar('sem_horario', p.id, 'Aprovado, sem horário livre',
          format('"%s" foi aprovado, mas já não há horário livre em %s. Escolha o horário.', p.title, to_char(p.post_date, 'DD/MM')));
        return new;
      end if;
    end loop;
  end if;
  if mudou and ((at at time zone tz)::date <> p.post_date or (at at time zone tz)::time > '20:00') then
    perform public.avisar('data_passou', p.id, 'Aprovado tarde para sair hoje',
      format('"%s" foi aprovado às %s, tarde para sair hoje. Escolha uma nova data para agendar.', p.title,
        to_char(now() at time zone tz, 'HH24"h"MI')));
    return new;
  end if;

  perform set_config('garten.sys', 'on', true);
  update public.posts set scheduled = true, scheduled_at = at, publish_status = 'agendado', publish_error = null
  where id = p.id;
  -- O gatilho do feed já agendou o Stories, se ele estava aprovado
  select * into st from public.posts where parent_id = p.id;
  if st.id is not null then
    extra := case when not st.scheduled then ' O Stories do card ainda não tem horário.'
      when st.interactive then format(' O cliente posta o Stories em %s.', public.quando_br(st.scheduled_at))
      else format(' O Stories sai em %s.', public.quando_br(st.scheduled_at)) end;
  end if;
  perform public.avisar('agendado', p.id, case when p.interactive then 'Stories com horário marcado' else 'Post agendado sozinho' end,
    format(case when p.interactive then '"%s" foi aprovado. O cliente posta em %s.%s'
                else '"%s" foi aprovado e sai em %s.%s Dá para mudar ou cancelar no card.' end, p.title, public.quando_br(at), extra));
  return new;
end $$;

-- ---------- Agendar à mão ----------
create or replace function public.schedule_post(p_post uuid, p_at timestamptz)
returns void language plpgsql security definer set search_path = public as $$
declare p public.posts; f public.posts;
begin
  if not public.is_admin() then raise exception 'forbidden'; end if;
  select * into p from public.posts where id = p_post for update;
  if not found then raise exception 'not found'; end if;
  if p.publish_status in ('publicando', 'publicado') then raise exception 'Post já publicado ou em publicação'; end if;
  perform set_config('garten.sys', 'on', true);
  if p_at is null then
    if p.parent_id is not null then raise exception 'O horário do Stories acompanha o feed. Desagende o feed.'; end if;
    update public.posts set scheduled = false, scheduled_at = null,
      publish_status = null, publish_error = null where id = p_post;
    return;
  end if;
  if p_at < now() + interval '5 minutes' or p_at > now() + interval '400 days' then
    raise exception 'Agende com pelo menos 5 minutos de antecedência';
  end if;
  if p.parent_id is not null then
    select * into f from public.posts where id = p.parent_id;
    if not f.scheduled and f.publish_status is distinct from 'publicado' then raise exception 'Agende o feed primeiro'; end if;
    if p_at < coalesce(f.scheduled_at, f.published_at) then raise exception 'O Stories não pode sair antes do feed'; end if;
    update public.posts set story_at = p_at, story_offset = null where id = p_post;
  elsif p.format is distinct from 'stories' and public.approved_caption(p_post) is null then
    raise exception 'Só dá para agendar post com legenda aprovada';
  end if;
  update public.posts set scheduled = true, scheduled_at = p_at,
    publish_status = 'agendado', publish_error = null where id = p_post;
end $$;

-- ---------- Sub card: só o admin mexe ----------
create or replace function public.add_story(p_feed uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare novo uuid;
begin
  if not public.is_admin() then raise exception 'forbidden'; end if;
  if exists (select 1 from public.posts where parent_id = p_feed) then raise exception 'Este post já tem um Stories'; end if;
  -- Título, mês e data vêm do feed (post_casado_linha)
  insert into public.posts (parent_id, format, story_offset, month_id, title, post_date)
  select id, 'stories', 60, month_id, title, post_date from public.posts where id = p_feed
  returning id into novo;
  if novo is null then raise exception 'not found'; end if;
  return novo;
end $$;

create or replace function public.remove_story(p_feed uuid)
returns void language plpgsql security definer set search_path = public as $$
declare st text;
begin
  if not public.is_admin() then raise exception 'forbidden'; end if;
  select coalesce(publish_status, '') into st from public.posts where parent_id = p_feed for update;
  if not found then raise exception 'Este post não tem Stories'; end if;
  if st in ('publicando', 'publicado') then raise exception 'O Stories já foi publicado'; end if;
  delete from public.posts where parent_id = p_feed;
end $$;

-- Horário do Stories: preset contado do feed (p_offset) ou data fixa (p_at)
create or replace function public.set_story_time(p_feed uuid, p_offset int, p_at timestamptz default null)
returns void language plpgsql security definer set search_path = public as $$
declare s public.posts; f public.posts;
begin
  if not public.is_admin() then raise exception 'forbidden'; end if;
  if num_nonnulls(p_offset, p_at) <> 1 or p_offset not in (0, 60, 120) then raise exception 'Horário inválido'; end if;
  select * into f from public.posts where id = p_feed for update;
  select * into s from public.posts where parent_id = p_feed for update;
  if s.id is null then raise exception 'Este post não tem Stories'; end if;
  if s.publish_status in ('publicando', 'publicado') then raise exception 'O Stories já foi publicado'; end if;
  if p_at is not null then
    if p_at < now() + interval '5 minutes' or p_at > now() + interval '400 days' then
      raise exception 'Escolha um horário com pelo menos 5 minutos de antecedência';
    end if;
    if p_at < coalesce(f.scheduled_at, f.published_at) then raise exception 'O Stories não pode sair antes do feed'; end if;
  end if;
  perform set_config('garten.sys', 'on', true);
  update public.posts set story_offset = p_offset, story_at = p_at where id = s.id;
  perform public.agenda_stories(p_feed);
end $$;

-- Interação: vale para o Stories do card e para o Stories avulso
create or replace function public.set_interaction(p_post uuid, p_on boolean, p_kind text default null, p_detail text default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'forbidden'; end if;
  update public.posts set interactive = coalesce(p_on, false),
    sticker_kind = p_kind, sticker_detail = nullif(btrim(coalesce(p_detail, '')), '')
  where id = p_post and format = 'stories' and publish_status is distinct from 'publicando' and publish_status is distinct from 'publicado';
  if not found then raise exception 'Só dá para marcar interação em Stories que ainda não saiu'; end if;
end $$;

-- Horário do feed antes da aprovação. Depois de agendado, quem muda é schedule_post.
create or replace function public.set_planned_time(p_post uuid, p_time time)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'forbidden'; end if;
  update public.posts set planned_time = p_time where id = p_post and parent_id is null and not scheduled;
  if not found then raise exception 'Post já agendado. Mude o horário no agendamento.'; end if;
end $$;

-- ---------- Envio ao cliente ----------
-- Manda uma peça. true = enviou, false = nada a enviar (ou peça já agendada/publicada).
create or replace function public.send_piece(p_post uuid, p_force boolean, p_casado boolean)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  p public.posts; last_copy public.versions; last_arte public.versions;
  sent_copy int; sent_arte int; copy_new bool; arte_new bool; resposta text;
  falta text[] := '{}'; onde text;
begin
  select * into p from public.posts where id = p_post for update;
  if p.publish_status in ('agendado', 'manual', 'publicando', 'publicado') then return false; end if;
  onde := case when p.parent_id is not null then ' no Stories' else '' end;

  select * into last_copy from public.versions where post_id = p_post and stage = 'copy' order by number desc limit 1;
  select * into last_arte from public.versions where post_id = p_post and stage = 'arte' order by number desc limit 1;
  select coalesce(max(number), 0) into sent_copy from public.versions where post_id = p_post and stage = 'copy' and sent;
  select coalesce(max(number), 0) into sent_arte from public.versions where post_id = p_post and stage = 'arte' and sent;

  if last_arte.id is null or coalesce(array_length(last_arte.asset_paths, 1), 0) = 0 then falta := falta || 'arte'::text; end if;
  -- Stories não tem legenda e o texto das telas é opcional
  if p.format is distinct from 'stories' then
    if last_copy.id is null or btrim(coalesce(last_copy.copy_text, '')) = '' then falta := falta || 'texto da arte'::text; end if;
    if last_copy.id is null or btrim(coalesce(last_copy.caption_text, '')) = '' then falta := falta || 'legenda'::text; end if;
  end if;
  if array_length(falta, 1) > 0 then raise exception 'Para enviar ao cliente falta%: %', onde, array_to_string(falta, ', '); end if;
  if not p_force and ((not last_copy.sent and last_copy.review_note is not null) or (not last_arte.sent and last_arte.review_note is not null)) then
    raise exception 'Tem ajuste interno pedido%. Espere a nova versão antes de enviar.', onde;
  end if;

  copy_new := coalesce(last_copy.number > sent_copy, false);
  arte_new := last_arte.number > sent_arte;
  if not (copy_new or arte_new) then
    select d.status into resposta from public.decisions d
    where d.post_id = p_post and d.stage = 'arte' and d.version_id = last_arte.id order by d.created_at desc limit 1;
    -- No casado, a peça que o cliente recusou segura o envio; a que está em dia fica como está
    if p_casado and not coalesce(resposta in ('reprovado', 'contestado'), false) then return false; end if;
    if not p_force then
      if p_casado then raise exception 'O cliente pediu ajuste%. Suba a nova versão antes de enviar.', coalesce(nullif(onde, ''), ' no feed'); end if;
      return false;
    end if;
  end if;

  update public.versions set sent = true, sent_at = now(), review_note = null, review_at = null, internal_ok = true
  where sent = false and id in (case when copy_new then last_copy.id end, case when arte_new then last_arte.id end);
  if not arte_new then
    insert into public.versions (post_id, stage, number, asset_paths, sent, sent_at, author_email, internal_ok)
    values (p_post, 'arte', last_arte.number + 1, last_arte.asset_paths, true, now(), last_arte.author_email, true);
  end if;
  return true;
end $$;

create or replace function public.send_post(p_post uuid, p_parts text default 'post', p_force boolean default false)
returns text language plpgsql security definer set search_path = public as $$
declare feed uuid; story uuid; foi boolean; foi_story boolean := false;
begin
  if not public.is_admin() then raise exception 'forbidden'; end if;
  if p_parts <> 'post' then raise exception 'O post vai ao cliente completo (arte e legenda juntas)'; end if;
  select coalesce(parent_id, id) into feed from public.posts where id = p_post;
  if feed is null then raise exception 'not found'; end if;
  select id into story from public.posts where parent_id = feed;
  foi := public.send_piece(feed, p_force, story is not null);
  if story is not null then foi_story := public.send_piece(story, p_force, true); end if;
  if not (foi or foi_story) then
    if not exists (select 1 from public.posts where id in (feed, story)
                   and (publish_status is null or publish_status not in ('agendado', 'manual', 'publicando', 'publicado'))) then
      raise exception 'Post agendado ou publicado. Desagende antes de enviar de novo.';
    end if;
    raise exception 'Nada novo para enviar ao cliente';
  end if;
  return 'post';
end $$;

-- ---------- Tirar da aprovação ----------
-- p_part diz a quem o motivo se refere: tudo, feed ou stories. As duas peças voltam juntas.
drop function if exists public.recall_post(uuid, text);
create or replace function public.recall_post(p_post uuid, p_note text default null, p_part text default 'tudo')
returns int language plpgsql security definer set search_path = public as $$
declare
  feed uuid; peca record; n int := 0; k int; livres int := 0;
  motivo text := nullif(left(btrim(coalesce(p_note, '')), 1500), ''); nota text;
begin
  if not public.is_admin() then raise exception 'forbidden'; end if;
  if p_part not in ('tudo', 'feed', 'stories') then raise exception 'Peça inválida'; end if;
  select coalesce(parent_id, id) into feed from public.posts where id = p_post;
  if feed is null then raise exception 'not found'; end if;
  for peca in select id, parent_id, publish_status from public.posts where id = feed or parent_id = feed order by parent_id nulls first for update loop
    continue when peca.publish_status in ('agendado', 'manual', 'publicando', 'publicado');
    livres := livres + 1;
    nota := case when p_part = 'tudo' or (p_part = 'stories') = (peca.parent_id is not null) then motivo end;
    update public.versions v set sent = false, sent_at = null, internal_ok = true,
      review_note = case when v.stage = 'arte' or not exists (select 1 from public.versions a where a.post_id = peca.id and a.stage = 'arte' and a.sent) then nota end,
      review_at = case when nota is not null then now() end
    where v.post_id = peca.id and v.sent
      and v.number = (select max(number) from public.versions x where x.post_id = peca.id and x.stage = v.stage and x.sent)
      and not exists (select 1 from public.decisions d where d.version_id = v.id);
    get diagnostics k = row_count;
    n := n + k;
  end loop;
  if livres = 0 then raise exception 'Post agendado ou publicado. Desagende antes de tirar da aprovação.'; end if;
  if n = 0 then raise exception 'Nada com o cliente aguardando resposta para tirar da aprovação'; end if;
  return n;
end $$;

-- ---------- Status à mão ----------
create or replace function public.set_post_status(p_post uuid, p_status text)
returns void language plpgsql security definer set search_path = public as $$
declare cur record; st text; ver uuid; story uuid; story_ver uuid;
begin
  if not public.is_admin() then raise exception 'forbidden'; end if;
  if p_status not in ('pendente', 'aprovado', 'reprovado', 'contestado', 'publicado') then raise exception 'Status inválido'; end if;
  select publish_status, ig_media_id, scheduled into cur from public.posts where id = p_post for update;
  if not found then raise exception 'Post não encontrado'; end if;
  if cur.publish_status = 'publicando' then raise exception 'O post está sendo publicado agora. Tente em instantes.'; end if;

  perform set_config('garten.sys', 'on', true);
  if p_status = 'publicado' then
    update public.posts set publish_status = 'publicado', published_at = coalesce(published_at, now()), publish_error = null where id = p_post;
    return;
  end if;

  if cur.publish_status = 'publicado' then
    if cur.ig_media_id is not null then raise exception 'Este post foi publicado pelo sistema no Instagram e não pode sair de publicado.'; end if;
    update public.posts set publish_status = case when cur.scheduled then 'agendado' else null end, published_at = null where id = p_post;
  end if;

  select v.stage, v.id into st, ver from public.versions v
    where v.post_id = p_post and v.sent and v.stage in ('arte', 'copy')
    order by case v.stage when 'arte' then 0 else 1 end, v.number desc limit 1;
  if st is null then st := 'pauta'; ver := null; end if;

  -- Aprovar o card aprova também o Stories que está com o cliente
  if p_status = 'aprovado' and st = 'arte' then
    select c.id, v.id into story, story_ver from public.posts c
      join public.versions v on v.post_id = c.id and v.stage = 'arte' and v.sent
      where c.parent_id = p_post and not c.scheduled order by v.number desc limit 1;
    if story is not null and not public.arte_approved(story) then
      insert into public.decisions (post_id, stage, version_id, actor, status, note, slide_notes)
      values (story, 'arte', story_ver, 'agencia', p_status, 'Status ajustado pela agência', '{}'::jsonb);
    end if;
  end if;
  insert into public.decisions (post_id, stage, version_id, actor, status, note, slide_notes)
    values (p_post, st, ver, 'agencia', p_status, 'Status ajustado pela agência', '{}'::jsonb);
end $$;

-- ---------- Publicação ----------
create or replace function public.claim_due_posts(p_limit int default 5)
returns setof uuid language plpgsql security definer set search_path = public as $$
declare r record;
begin
  perform set_config('garten.sys', 'on', true);
  -- Travado há mais de 15 min: vira erro. Nunca re-tenta sozinho (risco de post duplicado).
  update public.posts set publish_status = 'erro',
    publish_error = 'Publicação travou. Confira no Instagram antes de reagendar.'
  where publish_status = 'publicando' and scheduled_at < now() - interval '15 minutes';

  -- O feed não saiu: o Stories espera 6h e para, em vez de sair fora de hora
  update public.posts s set publish_status = 'erro',
    publish_error = 'O feed deste card não saiu, então o Stories ficou parado. Escolha um novo horário.'
  from public.posts f
  where f.id = s.parent_id and f.publish_status is distinct from 'publicado'
    and s.scheduled and s.publish_status = 'agendado'
    and s.scheduled_at < now() - interval '6 hours';

  -- Reserva: chegou a hora de um Stories que se posta à mão e ninguém marcou como postado
  for r in select s.id, s.title from public.posts s left join public.posts f on f.id = s.parent_id
    where s.scheduled and s.publish_status = 'manual'
      and s.scheduled_at <= now() and s.scheduled_at > now() - interval '24 hours'
      and (s.parent_id is null or f.publish_status = 'publicado')
      and not exists (select 1 from public.notifications n where n.post_id = s.id and n.kind = 'postar_stories' and n.created_at >= s.scheduled_at)
  loop
    perform public.avisar('postar_stories', r.id, 'Hora de postar o Stories',
      format('O Stories de "%s" tem interação e é o cliente quem posta. Se ele ainda não postou, avise pelo WhatsApp: a mensagem pronta está no card.', r.title));
  end loop;

  return query
  update public.posts p set publish_status = 'publicando', publish_attempts = p.publish_attempts + 1
  where p.id in (
    select x.id from public.posts x
    where x.scheduled and x.publish_status = 'agendado' and not x.interactive and x.scheduled_at <= now()
      and (x.parent_id is null or exists (select 1 from public.posts f where f.id = x.parent_id and f.publish_status = 'publicado'))
    order by x.scheduled_at limit p_limit
    for update skip locked)
  returning p.id;
end $$;

-- "Já postei", na página do cliente. Só a Edge Function chama, depois de conferir o token do mês.
create or replace function public.client_mark_story(p_post uuid, p_month uuid, p_done boolean)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  perform set_config('garten.sys', 'on', true);
  if p_done then
    update public.posts set publish_status = 'publicado', published_at = now()
    where id = p_post and month_id = p_month and format = 'stories' and interactive and scheduled and publish_status = 'manual';
  else
    update public.posts set publish_status = 'manual', published_at = null
    where id = p_post and month_id = p_month and format = 'stories' and interactive and scheduled
      and publish_status = 'publicado' and ig_media_id is null;
  end if;
  return found;
end $$;

create or replace function public.clear_stale_notifications()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.publish_status in ('agendado', 'manual', 'publicado')
     and new.publish_status is distinct from old.publish_status then
    update public.notifications set read_at = now()
    where post_id = new.id and read_at is null
      and (kind in ('data_passou', 'sem_horario') or (kind = 'postar_stories' and new.publish_status = 'publicado'));
  end if;
  return new;
end $$;

create or replace function public.notify_publish_error()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.publish_status = 'erro' and old.publish_status is distinct from 'erro' then
    insert into public.notifications (kind, post_id, title, body, url)
    values ('erro_publicacao', new.id, 'Erro ao publicar',
      format('%s"%s": %s', case when new.parent_id is not null then 'Stories de ' else '' end, new.title,
        left(coalesce(new.publish_error, 'erro desconhecido'), 200)), public.post_url(new.id));
  end if;
  return new;
end $$;

-- ---------- Quem pode chamar ----------
revoke all on function public.post_url(uuid), public.quando_br(timestamptz), public.hora_apos_ok(), public.avisar(text, uuid, text, text),
  public.post_casado_linha(), public.agenda_stories(uuid, boolean), public.stories_segue_feed(),
  public.send_piece(uuid, boolean, boolean), public.client_mark_story(uuid, uuid, boolean),
  public.claim_due_posts(int) from public, anon, authenticated;
grant execute on function public.client_mark_story(uuid, uuid, boolean), public.claim_due_posts(int) to service_role;
revoke all on function public.add_story(uuid), public.remove_story(uuid), public.set_story_time(uuid, int, timestamptz),
  public.set_interaction(uuid, boolean, text, text), public.set_planned_time(uuid, time),
  public.recall_post(uuid, text, text), public.send_post(uuid, text, boolean), public.schedule_post(uuid, timestamptz),
  public.set_post_status(uuid, text) from public, anon;
grant execute on function public.add_story(uuid), public.remove_story(uuid), public.set_story_time(uuid, int, timestamptz),
  public.set_interaction(uuid, boolean, text, text), public.set_planned_time(uuid, time),
  public.recall_post(uuid, text, text), public.send_post(uuid, text, boolean), public.schedule_post(uuid, timestamptz),
  public.set_post_status(uuid, text) to authenticated;
notify pgrst, 'reload schema';
