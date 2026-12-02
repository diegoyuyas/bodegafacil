-- =====================================================================
-- Vende Fácil — Etapa 4a: ventas, kardex, caja y reserva de series en la nube
-- Ejecutar en SQL Editor de ITECTDY_TST1, DESPUÉS de 005. Se puede repetir sin problema.
--
--   venta, detalle_venta, movimiento_inventario, movimiento_caja
--       Igual que el catálogo: negocio_id + id uuid + RLS + multi-celular para escribir.
--       Las fechas «fecha_hora» se guardan como TEXTO tal como las anota el celular (hora local):
--       así nunca se corren por zona horaria.
--   serie_reservada + reclamar_serie()
--       Cada serie de comprobantes (ej. B001) pertenece a UN solo celular. Se reserva con internet
--       al configurarla; después ese celular emite sin conexión y nunca repite un número.
-- NO se guardan aquí: stock_actual, saldo de caja (saldo_resultante), saldos de fiados.
-- =====================================================================

create table if not exists public.venta (
  negocio_id            uuid not null references public.negocio(id) on delete cascade,
  id                    uuid not null,
  fecha_hora            text not null,
  cliente_uuid          uuid,
  metodo_pago           text not null,
  subtotal              numeric(14,4) not null,
  total                 numeric(14,4) not null,
  ganancia_estimada     numeric(14,4) not null default 0,
  anulada               boolean not null default false,
  motivo_anulacion      text,
  telefono_whatsapp     text,
  cliente_nombre_libre  text,
  tipo_comprobante      text not null default 'nota_venta',
  serie                 text,
  numero_comprobante    integer,
  fecha_anulacion       text,
  dispositivo_id        text,
  creado_en             timestamptz not null default now(),
  actualizado_en        timestamptz not null default now(),
  eliminado_en          timestamptz,
  servidor_en           timestamptz not null default clock_timestamp(),
  primary key (negocio_id, id)
);

create table if not exists public.detalle_venta (
  negocio_id        uuid not null references public.negocio(id) on delete cascade,
  id                uuid not null,
  venta_uuid        uuid not null,
  producto_uuid     uuid not null,
  cantidad          numeric(14,4) not null,
  precio_unitario   numeric(14,4) not null,
  costo_unitario    numeric(14,4) not null,
  subtotal          numeric(14,4) not null,
  ganancia_linea    numeric(14,4) not null,
  descripcion       text,
  unidad            text,
  factor_stock      integer not null default 1,
  actualizado_en    timestamptz not null default now(),
  eliminado_en      timestamptz,
  servidor_en       timestamptz not null default clock_timestamp(),
  primary key (negocio_id, id)
);

create table if not exists public.movimiento_inventario (
  negocio_id        uuid not null references public.negocio(id) on delete cascade,
  id                uuid not null,
  producto_uuid     uuid not null,
  tipo              text not null check (tipo in ('entrada', 'salida', 'ajuste')),
  cantidad          numeric(14,4) not null,
  motivo            text not null,
  venta_uuid        uuid,
  compra_uuid       uuid,
  fecha_hora        text not null,
  dispositivo_id    text,
  actualizado_en    timestamptz not null default now(),
  eliminado_en      timestamptz,
  servidor_en       timestamptz not null default clock_timestamp(),
  primary key (negocio_id, id)
);

create table if not exists public.movimiento_caja (
  negocio_id        uuid not null references public.negocio(id) on delete cascade,
  id                uuid not null,
  tipo              text not null check (tipo in ('ingreso', 'egreso')),
  monto             numeric(14,4) not null,
  concepto          text not null,
  metodo_pago       text,
  venta_uuid        uuid,
  compra_uuid       uuid,
  cliente_uuid      uuid,
  pago_anulado      boolean not null default false,
  clase             text not null default 'normal',
  fecha_hora        text not null,
  dispositivo_id    text,
  actualizado_en    timestamptz not null default now(),
  eliminado_en      timestamptz,
  servidor_en       timestamptz not null default clock_timestamp(),
  primary key (negocio_id, id)
);

-- Triggers, RLS, políticas y permisos.
--   venta y movimiento_caja se pueden corregir después (anular una venta, marcar un pago anulado):
--       «gana el último», como el catálogo.
--   detalle_venta y movimiento_inventario NO cambian nunca: solo se insertan (un reenvío se ignora).
do $ventas$
declare
  t text;
  modificable boolean;
begin
  foreach t in array array['venta', 'detalle_venta', 'movimiento_inventario', 'movimiento_caja'] loop
    modificable := t in ('venta', 'movimiento_caja');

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
    if modificable then
      execute format('create policy %1$s_editar on public.%1$s for update to authenticated
                        using (negocio_id in (select public.negocios_del_usuario()))
                        with check (negocio_id in (select public.negocios_del_usuario())
                                    and public.multicelular_vigente(negocio_id))', t);
    end if;

    execute format('revoke all on public.%I from anon, authenticated', t);
    if modificable then
      execute format('grant select, insert, update on public.%I to authenticated', t);
    else
      execute format('grant select, insert on public.%I to authenticated', t);
    end if;
  end loop;
end
$ventas$;
-- Sin DELETE para nadie: nada se borra de la nube.

-- ---------------------------------------------------------------------
-- Reserva de series de comprobantes (una serie = un solo celular)
-- ---------------------------------------------------------------------
create table if not exists public.serie_reservada (
  negocio_id      uuid not null references public.negocio(id) on delete cascade,
  tipo            text not null,
  serie           text not null,
  dispositivo_id  text not null,
  reservada_por   uuid not null references auth.users(id),
  reservada_en    timestamptz not null default now(),
  primary key (negocio_id, tipo, serie)
);
alter table public.serie_reservada enable row level security;

drop policy if exists serie_reservada_ver on public.serie_reservada;
create policy serie_reservada_ver on public.serie_reservada for select to authenticated
  using (negocio_id in (select public.negocios_del_usuario()));
revoke all on public.serie_reservada from anon, authenticated;
grant select on public.serie_reservada to authenticated;

-- {ok:true} si la serie quedó (o ya estaba) reservada para ESE celular;
-- {ok:false, motivo:'ocupada'} si ya la usa otro celular del negocio.
create or replace function public.reclamar_serie(p_negocio uuid, p_tipo text, p_serie text, p_dispositivo text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_dueno text;
begin
  if (select auth.uid()) is null then raise exception 'Debes iniciar sesión.'; end if;
  if p_negocio not in (select public.negocios_del_usuario()) then
    raise exception 'No perteneces a ese negocio.';
  end if;
  if btrim(coalesce(p_tipo, '')) = '' or btrim(coalesce(p_serie, '')) = '' or btrim(coalesce(p_dispositivo, '')) = '' then
    raise exception 'Faltan datos de la serie.';
  end if;

  insert into public.serie_reservada (negocio_id, tipo, serie, dispositivo_id, reservada_por)
  values (p_negocio, p_tipo, upper(btrim(p_serie)), btrim(p_dispositivo), (select auth.uid()))
  on conflict (negocio_id, tipo, serie) do nothing;

  select dispositivo_id into v_dueno from public.serie_reservada
   where negocio_id = p_negocio and tipo = p_tipo and serie = upper(btrim(p_serie));
  if v_dueno = btrim(p_dispositivo) then
    return jsonb_build_object('ok', true);
  end if;
  return jsonb_build_object('ok', false, 'motivo', 'ocupada');
end;
$$;
revoke all on function public.reclamar_serie(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.reclamar_serie(uuid, text, text, text) to authenticated;
