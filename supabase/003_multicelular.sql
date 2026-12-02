-- =====================================================================
-- Vende Fácil — Etapa 2b: permiso «multi-celular» y código de negocio
-- Ejecutar en SQL Editor de ITECTDY_TST1, DESPUÉS de 001 (se puede repetir sin problema).
--
-- Qué agrega:
--   negocio.codigo              Código corto de 6 caracteres (ej. K7M2QX). Los trabajadores lo usan
--                               junto con su usuario para ingresar. Nadie puede cambiarlo.
--   negocio.multi_celular_hasta Fecha hasta la que el negocio tiene «multi-celular». La pones tú, a mano,
--                               en Table Editor. Sin fecha o vencida: se puede LEER, pero no escribir
--                               datos sincronizados (hoy: productos).
-- =====================================================================

alter table public.negocio add column if not exists codigo text;
alter table public.negocio add column if not exists multi_celular_hasta timestamptz;

-- Generador de códigos de negocio (6 caracteres, sin repetir).
create or replace function public.generar_codigo_negocio()
returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_codigo text;
begin
  loop
    v_codigo := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
    exit when not exists (select 1 from public.negocio n where n.codigo = v_codigo);
  end loop;
  return v_codigo;
end;
$$;

-- Los negocios que ya existían reciben su código.
update public.negocio set codigo = public.generar_codigo_negocio() where codigo is null;
alter table public.negocio alter column codigo set not null;
create unique index if not exists idx_negocio_codigo on public.negocio(codigo);

-- crear_negocio ahora también genera el código (misma firma que en 001).
create or replace function public.crear_negocio(p_nombre text, p_mi_nombre text)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_id  uuid;
begin
  if v_uid is null then raise exception 'Debes iniciar sesión.'; end if;
  if btrim(coalesce(p_nombre, '')) = '' or char_length(btrim(p_nombre)) > 80 then
    raise exception 'Escribe el nombre del negocio (máximo 80 letras).';
  end if;
  if btrim(coalesce(p_mi_nombre, '')) = '' or char_length(btrim(p_mi_nombre)) > 60 then
    raise exception 'Escribe tu nombre (máximo 60 letras).';
  end if;
  if (select count(*) from public.negocio n where n.creado_por = v_uid) >= 3 then
    raise exception 'Una cuenta puede crear hasta 3 negocios.';
  end if;

  insert into public.negocio (nombre, creado_por, codigo)
  values (btrim(p_nombre), v_uid, public.generar_codigo_negocio())
  returning id into v_id;
  insert into public.miembro_negocio (negocio_id, usuario_id, rol, nombre)
  values (v_id, v_uid, 'administrador', btrim(p_mi_nombre));
  return v_id;
end;
$$;

-- ¿El negocio tiene «multi-celular» vigente ahora mismo?
create or replace function public.multicelular_vigente(p_negocio uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select coalesce((select n.multi_celular_hasta > now() from public.negocio n where n.id = p_negocio), false);
$$;

-- Escribir productos exige multi-celular vigente (leer no).
drop policy if exists producto_crear on public.producto;
create policy producto_crear on public.producto
  for insert to authenticated
  with check (negocio_id in (select public.negocios_del_usuario()) and public.multicelular_vigente(negocio_id));

drop policy if exists producto_editar on public.producto;
create policy producto_editar on public.producto
  for update to authenticated
  using (negocio_id in (select public.negocios_del_usuario()))
  with check (negocio_id in (select public.negocios_del_usuario()) and public.multicelular_vigente(negocio_id));

-- Permisos: la app no puede tocar ni el código ni la fecha (solo tú, desde el panel de Supabase).
revoke all on function public.generar_codigo_negocio()            from public, anon, authenticated;
revoke all on function public.crear_negocio(text, text)           from public, anon, authenticated;
revoke all on function public.multicelular_vigente(uuid)          from public, anon, authenticated;
grant execute on function public.crear_negocio(text, text)        to authenticated;
grant execute on function public.multicelular_vigente(uuid)       to authenticated;
-- (negocio ya solo permite UPDATE de la columna `nombre` para authenticated; ver 001.)
