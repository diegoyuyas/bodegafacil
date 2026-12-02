-- =====================================================================
-- Vende Fácil — Etapa 3: catálogo en la nube (categorías, clientes, proveedores)
-- Ejecutar en SQL Editor de ITECTDY_TST1, DESPUÉS de 003. Se puede repetir sin problema.
--
-- Qué hace:
--   1. Crea categoria, cliente y proveedor en la nube (igual que producto: negocio_id + id uuid + RLS).
--   2. «Gana el último»: si llega una escritura MÁS VIEJA que la guardada, se ignora en silencio.
--   3. Escribir exige multi-celular vigente (igual que producto); leer no.
-- NO se guardan aquí el stock ni el saldo de fiados: eso llega en la Etapa 4 (por movimientos).
-- =====================================================================

-- Función compartida por todas las tablas sincronizadas (reemplaza la de 001).
create or replace function public.preparar_fila_sincronizada()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if new.negocio_id <> old.negocio_id or new.id <> old.id then
      raise exception 'No se puede cambiar el negocio ni el id de una fila.';
    end if;
    -- Última escritura gana: lo más viejo que lo ya guardado se descarta sin error.
    if new.actualizado_en < old.actualizado_en then
      return null;
    end if;
  end if;
  new.servidor_en := clock_timestamp();
  return new;
end;
$$;
revoke all on function public.preparar_fila_sincronizada() from public, anon, authenticated;

create table if not exists public.categoria (
  negocio_id      uuid not null references public.negocio(id) on delete cascade,
  id              uuid not null,
  nombre          text not null,
  activo          boolean not null default true,
  creado_en       timestamptz not null default now(),
  actualizado_en  timestamptz not null default now(),
  eliminado_en    timestamptz,
  servidor_en     timestamptz not null default clock_timestamp(),
  primary key (negocio_id, id)
);

create table if not exists public.cliente (
  negocio_id      uuid not null references public.negocio(id) on delete cascade,
  id              uuid not null,
  nombre          text not null,
  documento       text,
  telefono        text,
  direccion       text,
  activo          boolean not null default true,
  creado_en       timestamptz not null default now(),
  actualizado_en  timestamptz not null default now(),
  eliminado_en    timestamptz,
  servidor_en     timestamptz not null default clock_timestamp(),
  primary key (negocio_id, id)
);

create table if not exists public.proveedor (
  negocio_id      uuid not null references public.negocio(id) on delete cascade,
  id              uuid not null,
  nombre          text not null,
  ruc             text,
  contacto        text,
  telefono        text,
  direccion       text,
  activo          boolean not null default true,
  creado_en       timestamptz not null default now(),
  actualizado_en  timestamptz not null default now(),
  eliminado_en    timestamptz,
  servidor_en     timestamptz not null default clock_timestamp(),
  primary key (negocio_id, id)
);

-- Triggers, RLS, políticas y permisos: iguales para las 4 tablas del catálogo.
do $catalogo$
declare
  t text;
begin
  foreach t in array array['categoria', 'cliente', 'proveedor', 'producto'] loop
    execute format('create index if not exists idx_%1$s_servidor on public.%1$s(negocio_id, servidor_en)', t);
    execute format('alter table public.%I enable row level security', t);

    execute format('drop trigger if exists trg_%1$s_preparar on public.%1$s', t);
    execute format('create trigger trg_%1$s_preparar before insert or update on public.%1$s
                      for each row execute function public.preparar_fila_sincronizada()', t);

    execute format('drop policy if exists %1$s_ver on public.%1$s', t);
    execute format('create policy %1$s_ver on public.%1$s for select to authenticated
                      using (negocio_id in (select public.negocios_del_usuario()))', t);

    execute format('drop policy if exists %1$s_crear on public.%1$s', t);
    execute format('create policy %1$s_crear on public.%1$s for insert to authenticated
                      with check (negocio_id in (select public.negocios_del_usuario())
                                  and public.multicelular_vigente(negocio_id))', t);

    execute format('drop policy if exists %1$s_editar on public.%1$s', t);
    execute format('create policy %1$s_editar on public.%1$s for update to authenticated
                      using (negocio_id in (select public.negocios_del_usuario()))
                      with check (negocio_id in (select public.negocios_del_usuario())
                                  and public.multicelular_vigente(negocio_id))', t);

    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update on public.%I to authenticated', t);
  end loop;
end
$catalogo$;
-- Sin política de DELETE a propósito: nada se borra, se marca `activo`/`eliminado_en`.
