-- =====================================================================
-- Vende Fácil — Etapa 4b: fiados en la nube (deudas, pagos y bitácora de anulaciones)
-- Ejecutar en SQL Editor de ITECTDY_TST1, DESPUÉS de 007. Se puede repetir sin problema.
--
--   deuda_cliente         Una deuda por venta al fiado. No cambia nunca (solo se inserta).
--                         `ajuste_base` = lo ya reducido de esa deuda SIN constar en los pagos (datos antiguos);
--                         casi siempre es 0. Con él, todos los celulares parten del mismo saldo real.
--   pago_deuda            Un pago (una porción de un abono). Solo puede cambiar al ANULARLO («gana el último»).
--                         `abono_uuid` agrupa las porciones de un mismo abono (el contador local no sirve entre celulares).
--   bitacora_anulacion_pago   Registro de pagos anulados. Solo se inserta.
--   cliente               Se agregan fecha_compromiso y ultimo_recordatorio_en (cobranza compartida).
--   movimiento_caja       Se agrega abono_uuid (a qué abono corresponde un cobro).
-- NO se guardan aquí los saldos: cada celular los lleva con los pagos y las anulaciones.
-- =====================================================================

alter table public.cliente add column if not exists fecha_compromiso text;
alter table public.cliente add column if not exists ultimo_recordatorio_en text;
alter table public.movimiento_caja add column if not exists abono_uuid uuid;

create table if not exists public.deuda_cliente (
  negocio_id      uuid not null references public.negocio(id) on delete cascade,
  id              uuid not null,
  cliente_uuid    uuid not null,
  venta_uuid      uuid,
  monto           numeric(14,4) not null,
  ajuste_base     numeric(14,4) not null default 0,
  fecha           text not null,
  actualizado_en  timestamptz not null default now(),
  eliminado_en    timestamptz,
  servidor_en     timestamptz not null default clock_timestamp(),
  primary key (negocio_id, id)
);

create table if not exists public.pago_deuda (
  negocio_id        uuid not null references public.negocio(id) on delete cascade,
  id                uuid not null,
  cliente_uuid      uuid not null,
  deuda_uuid        uuid,
  monto             numeric(14,4) not null,
  metodo_pago       text not null,
  nota              text,
  abono_uuid        uuid,
  anulado           boolean not null default false,
  motivo_anulacion  text,
  fecha_anulacion   text,
  fecha             text not null,
  dispositivo_id    text,
  actualizado_en    timestamptz not null default now(),
  eliminado_en      timestamptz,
  servidor_en       timestamptz not null default clock_timestamp(),
  primary key (negocio_id, id)
);

create table if not exists public.bitacora_anulacion_pago (
  negocio_id        uuid not null references public.negocio(id) on delete cascade,
  id                uuid not null,
  cliente_uuid      uuid,
  cliente_nombre    text not null,
  monto             numeric(14,4) not null,
  metodo_pago       text not null,
  fecha_pago        text not null,
  motivo            text not null,
  detalle           text not null,
  fecha_anulacion   text not null,
  actualizado_en    timestamptz not null default now(),
  eliminado_en      timestamptz,
  servidor_en       timestamptz not null default clock_timestamp(),
  primary key (negocio_id, id)
);

do $fiados$
declare
  t text;
  modificable boolean;
begin
  foreach t in array array['deuda_cliente', 'pago_deuda', 'bitacora_anulacion_pago'] loop
    modificable := (t = 'pago_deuda');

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
$fiados$;
-- Sin DELETE para nadie: nada se borra de la nube.
