-- =====================================================================
-- Vende Fácil — Etapa 2a: base de seguridad en Supabase
-- Ejecutar SOLO en el proyecto de PRUEBAS (ITECTDY_TST1), en SQL Editor.
-- Se puede ejecutar más de una vez sin romper nada.
--
-- Qué crea:
--   negocio, miembro_negocio, invitacion, intento_invitacion
--   funciones: negocios_del_usuario, es_admin_del_negocio,
--              crear_negocio, crear_invitacion, unirse_con_codigo
--   producto (modelo para las demás tablas que se sincronizarán)
-- Regla de oro: cada negocio solo ve sus filas (RLS en TODAS las tablas).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Tablas de cuentas
-- ---------------------------------------------------------------------
create table if not exists public.negocio (
  id          uuid primary key default gen_random_uuid(),
  nombre      text not null check (char_length(btrim(nombre)) between 1 and 80),
  creado_por  uuid not null references auth.users(id),
  creado_en   timestamptz not null default now()
);

create table if not exists public.miembro_negocio (
  negocio_id  uuid not null references public.negocio(id) on delete cascade,
  usuario_id  uuid not null references auth.users(id) on delete cascade,
  rol         text not null check (rol in ('administrador','estandar')),
  nombre      text not null check (char_length(btrim(nombre)) between 1 and 60),
  activo      boolean not null default true,
  creado_en   timestamptz not null default now(),
  primary key (negocio_id, usuario_id)
);
create index if not exists idx_miembro_negocio_usuario on public.miembro_negocio(usuario_id);

-- El código de invitación NO se guarda: solo su huella (sha256). Se ve una única vez, al crearlo.
create table if not exists public.invitacion (
  id           uuid primary key default gen_random_uuid(),
  negocio_id   uuid not null references public.negocio(id) on delete cascade,
  codigo_hash  text not null unique,
  rol          text not null default 'estandar' check (rol in ('administrador','estandar')),
  creado_por   uuid not null references auth.users(id),
  creado_en    timestamptz not null default now(),
  vence_en     timestamptz not null,
  usado_por    uuid references auth.users(id),
  usado_en     timestamptz,
  revocada     boolean not null default false
);
create index if not exists idx_invitacion_negocio on public.invitacion(negocio_id);

-- Intentos fallidos de unirse con un código (freno contra adivinarlos). Nadie la lee desde la app.
create table if not exists public.intento_invitacion (
  id          bigint generated always as identity primary key,
  usuario_id  uuid not null,
  creado_en   timestamptz not null default now()
);
create index if not exists idx_intento_invitacion_usuario on public.intento_invitacion(usuario_id, creado_en);

alter table public.negocio            enable row level security;
alter table public.miembro_negocio    enable row level security;
alter table public.invitacion         enable row level security;
alter table public.intento_invitacion enable row level security;  -- sin políticas: nadie entra directo

-- ---------------------------------------------------------------------
-- 2. Funciones auxiliares (las usan las políticas)
-- ---------------------------------------------------------------------
create or replace function public.negocios_del_usuario()
returns setof uuid
language sql stable security definer set search_path = ''
as $$
  select m.negocio_id
    from public.miembro_negocio m
   where m.usuario_id = (select auth.uid())
     and m.activo;
$$;

create or replace function public.es_admin_del_negocio(p_negocio uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1
      from public.miembro_negocio m
     where m.negocio_id = p_negocio
       and m.usuario_id = (select auth.uid())
       and m.activo
       and m.rol = 'administrador'
  );
$$;

-- ---------------------------------------------------------------------
-- 3. Funciones que usa la app (crear negocio, invitar, unirse)
-- ---------------------------------------------------------------------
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
  -- Freno contra abuso del plan gratis: máximo 3 negocios por cuenta.
  if (select count(*) from public.negocio n where n.creado_por = v_uid) >= 3 then
    raise exception 'Una cuenta puede crear hasta 3 negocios.';
  end if;

  insert into public.negocio (nombre, creado_por) values (btrim(p_nombre), v_uid) returning id into v_id;
  insert into public.miembro_negocio (negocio_id, usuario_id, rol, nombre)
  values (v_id, v_uid, 'administrador', btrim(p_mi_nombre));
  return v_id;
end;
$$;

-- Devuelve el código en claro (ej. 'A1B2-C3D4-E5F6'). Es la única vez que se puede ver.
create or replace function public.crear_invitacion(p_negocio uuid, p_rol text default 'estandar', p_dias integer default 7)
returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_norm text;
begin
  if (select auth.uid()) is null then raise exception 'Debes iniciar sesión.'; end if;
  if not public.es_admin_del_negocio(p_negocio) then
    raise exception 'Solo un administrador puede invitar.';
  end if;
  if p_rol is null or p_rol not in ('administrador','estandar') then raise exception 'Rol no válido.'; end if;
  if p_dias is null or p_dias < 1 or p_dias > 30 then raise exception 'Los días deben estar entre 1 y 30.'; end if;
  if (select count(*) from public.invitacion i
       where i.negocio_id = p_negocio and i.usado_en is null and not i.revocada and i.vence_en > now()) >= 20 then
    raise exception 'Hay demasiadas invitaciones sin usar. Revoca alguna.';
  end if;

  v_norm := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));  -- 48 bits aleatorios
  insert into public.invitacion (negocio_id, codigo_hash, rol, creado_por, vence_en)
  values (p_negocio, encode(sha256(convert_to(v_norm, 'UTF8')), 'hex'), p_rol, (select auth.uid()),
          now() + make_interval(days => p_dias));

  return substr(v_norm, 1, 4) || '-' || substr(v_norm, 5, 4) || '-' || substr(v_norm, 9, 4);
end;
$$;

-- No lanza error por un código malo: devuelve {ok:false, motivo} para poder contar los intentos.
-- motivo: 'codigo_invalido' (no existe, ya se usó, venció o se revocó) | 'bloqueado' (5 fallos en 1 hora).
create or replace function public.unirse_con_codigo(p_codigo text, p_nombre text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_uid    uuid := (select auth.uid());
  v_norm   text;
  v_inv    public.invitacion%rowtype;
  v_fallos integer;
begin
  if v_uid is null then raise exception 'Debes iniciar sesión.'; end if;
  if btrim(coalesce(p_nombre, '')) = '' or char_length(btrim(p_nombre)) > 60 then
    raise exception 'Escribe tu nombre (máximo 60 letras).';
  end if;

  delete from public.intento_invitacion where creado_en < now() - interval '1 day';
  select count(*) into v_fallos
    from public.intento_invitacion where usuario_id = v_uid and creado_en > now() - interval '1 hour';
  if v_fallos >= 5 then
    return jsonb_build_object('ok', false, 'motivo', 'bloqueado');
  end if;

  v_norm := upper(regexp_replace(coalesce(p_codigo, ''), '[^0-9A-Za-z]', '', 'g'));
  select * into v_inv
    from public.invitacion i
   where i.codigo_hash = encode(sha256(convert_to(v_norm, 'UTF8')), 'hex')
     and i.usado_en is null
     and not i.revocada
     and i.vence_en > now()
   for update;

  if not found then
    insert into public.intento_invitacion (usuario_id) values (v_uid);
    return jsonb_build_object('ok', false, 'motivo', 'codigo_invalido');
  end if;

  insert into public.miembro_negocio (negocio_id, usuario_id, rol, nombre)
  values (v_inv.negocio_id, v_uid, v_inv.rol, btrim(p_nombre))
  on conflict (negocio_id, usuario_id)
  do update set rol = excluded.rol, nombre = excluded.nombre, activo = true;

  update public.invitacion set usado_por = v_uid, usado_en = now() where id = v_inv.id;

  return jsonb_build_object('ok', true, 'negocio_id', v_inv.negocio_id, 'rol', v_inv.rol);
end;
$$;

-- Nunca se puede quitar o desactivar al último administrador activo de un negocio.
create or replace function public.proteger_ultimo_admin()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if old.rol = 'administrador' and old.activo and (new.rol <> 'administrador' or not new.activo) then
    if not exists (
      select 1 from public.miembro_negocio m
       where m.negocio_id = old.negocio_id and m.usuario_id <> old.usuario_id
         and m.rol = 'administrador' and m.activo
    ) then
      raise exception 'El negocio debe tener al menos un administrador activo.';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_proteger_ultimo_admin on public.miembro_negocio;
create trigger trg_proteger_ultimo_admin
  before update on public.miembro_negocio
  for each row execute function public.proteger_ultimo_admin();

-- ---------------------------------------------------------------------
-- 4. Políticas RLS de las tablas de cuentas
-- ---------------------------------------------------------------------
drop policy if exists negocio_ver on public.negocio;
create policy negocio_ver on public.negocio
  for select to authenticated
  using (id in (select public.negocios_del_usuario()));

drop policy if exists negocio_editar on public.negocio;
create policy negocio_editar on public.negocio
  for update to authenticated
  using (public.es_admin_del_negocio(id))
  with check (public.es_admin_del_negocio(id));

drop policy if exists miembro_ver on public.miembro_negocio;
create policy miembro_ver on public.miembro_negocio
  for select to authenticated
  using (negocio_id in (select public.negocios_del_usuario()));

drop policy if exists miembro_editar on public.miembro_negocio;
create policy miembro_editar on public.miembro_negocio
  for update to authenticated
  using (public.es_admin_del_negocio(negocio_id))
  with check (public.es_admin_del_negocio(negocio_id));

drop policy if exists invitacion_ver on public.invitacion;
create policy invitacion_ver on public.invitacion
  for select to authenticated
  using (public.es_admin_del_negocio(negocio_id));

drop policy if exists invitacion_revocar on public.invitacion;
create policy invitacion_revocar on public.invitacion
  for update to authenticated
  using (public.es_admin_del_negocio(negocio_id))
  with check (public.es_admin_del_negocio(negocio_id));

-- ---------------------------------------------------------------------
-- 5. producto en la nube (modelo para las demás tablas)
--    - id = el `uuid` que cada celular guarda en su fila local.
--    - categoria_uuid = el uuid de la categoría (no el id numérico del celular).
--    - actualizado_en = fecha de cambio puesta por el celular (para mostrar).
--    - servidor_en    = fecha puesta por el SERVIDOR en cada cambio: es la que usará
--                       la sincronización para pedir "lo que cambió desde la última vez".
--    - No se borra: se marca eliminado_en.
-- ---------------------------------------------------------------------
create table if not exists public.producto (
  negocio_id       uuid not null references public.negocio(id) on delete cascade,
  id               uuid not null,
  nombre           text not null,
  categoria_uuid   uuid,
  codigo           text,
  precio_venta     numeric(14,4) not null check (precio_venta >= 0),
  costo            numeric(14,4) not null check (costo >= 0),
  stock_actual     numeric(14,4) not null default 0,   -- se revisa en la Etapa 4 (stock por movimientos)
  stock_minimo     numeric(14,4) not null default 0,
  controla_stock   boolean not null default true,
  tipo             text not null default 'venta_compra' check (tipo in ('venta_compra','insumo')),
  unidad_medida    text not null default 'unidad',
  forma_venta      text not null default 'entero' check (forma_venta in ('entero','fraccion')),
  unidad_entera    text,
  unidad_fraccion  text,
  factor_fraccion  integer check (factor_fraccion is null or factor_fraccion >= 2),
  precio_fraccion  numeric(14,4) check (precio_fraccion is null or precio_fraccion >= 0),
  alias            text,
  activo           boolean not null default true,
  creado_en        timestamptz not null default now(),
  actualizado_en   timestamptz not null default now(),
  eliminado_en     timestamptz,
  servidor_en      timestamptz not null default clock_timestamp(),
  primary key (negocio_id, id)
);
create index if not exists idx_producto_servidor on public.producto(negocio_id, servidor_en);

alter table public.producto enable row level security;

-- Sella la hora del servidor y no deja mover una fila a otro negocio ni cambiarle el id.
create or replace function public.preparar_fila_sincronizada()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and (new.negocio_id <> old.negocio_id or new.id <> old.id) then
    raise exception 'No se puede cambiar el negocio ni el id de una fila.';
  end if;
  new.servidor_en := clock_timestamp();
  return new;
end;
$$;

drop trigger if exists trg_producto_preparar on public.producto;
create trigger trg_producto_preparar
  before insert or update on public.producto
  for each row execute function public.preparar_fila_sincronizada();

drop policy if exists producto_ver on public.producto;
create policy producto_ver on public.producto
  for select to authenticated
  using (negocio_id in (select public.negocios_del_usuario()));

drop policy if exists producto_crear on public.producto;
create policy producto_crear on public.producto
  for insert to authenticated
  with check (negocio_id in (select public.negocios_del_usuario()));

drop policy if exists producto_editar on public.producto;
create policy producto_editar on public.producto
  for update to authenticated
  using (negocio_id in (select public.negocios_del_usuario()))
  with check (negocio_id in (select public.negocios_del_usuario()));
-- Sin política de DELETE a propósito: los productos no se borran, se marcan con eliminado_en.
-- Por ahora cualquier miembro activo puede leer y escribir; los permisos por rol se afinan al sincronizar.

-- ---------------------------------------------------------------------
-- 6. Permisos (lo mínimo). `anon` (sin sesión) no puede nada.
-- ---------------------------------------------------------------------
revoke all on public.negocio, public.miembro_negocio, public.invitacion,
              public.intento_invitacion, public.producto from anon, authenticated;

grant select                                   on public.negocio         to authenticated;
grant update (nombre)                          on public.negocio         to authenticated;
grant select                                   on public.miembro_negocio to authenticated;
grant update (rol, activo, nombre)             on public.miembro_negocio to authenticated;
grant select                                   on public.invitacion      to authenticated;
grant update (revocada)                        on public.invitacion      to authenticated;
grant select, insert, update                   on public.producto        to authenticated;

revoke all on function public.negocios_del_usuario()                        from public, anon, authenticated;
revoke all on function public.es_admin_del_negocio(uuid)                    from public, anon, authenticated;
revoke all on function public.crear_negocio(text, text)                     from public, anon, authenticated;
revoke all on function public.crear_invitacion(uuid, text, integer)         from public, anon, authenticated;
revoke all on function public.unirse_con_codigo(text, text)                 from public, anon, authenticated;
revoke all on function public.proteger_ultimo_admin()                       from public, anon, authenticated;
revoke all on function public.preparar_fila_sincronizada()                  from public, anon, authenticated;

grant execute on function public.negocios_del_usuario()                     to authenticated;
grant execute on function public.es_admin_del_negocio(uuid)                 to authenticated;
grant execute on function public.crear_negocio(text, text)                  to authenticated;
grant execute on function public.crear_invitacion(uuid, text, integer)     to authenticated;
grant execute on function public.unirse_con_codigo(text, text)             to authenticated;
