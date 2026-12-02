-- =====================================================================
-- Vende Fácil — Etapa 4c: compras en la nube
-- Ejecutar en SQL Editor de ITECTDY_TST1, DESPUÉS de 009. Se puede repetir sin problema.
--
--   compra          Una compra. Puede corregirse (modificar, anular): «gana el último».
--   detalle_compra  Líneas de la compra. Al MODIFICAR una compra la app borra sus líneas y crea otras:
--                   en la nube una línea borrada se marca con `eliminado_en` (nunca se borra de verdad) y los
--                   demás celulares la borran de su copia.
-- El stock y el egreso de caja de una compra NO están aquí: viajan con sus movimientos (kardex y caja).
-- =====================================================================

create table if not exists public.compra (
  negocio_id              uuid not null references public.negocio(id) on delete cascade,
  id                      uuid not null,
  proveedor_uuid          uuid,
  proveedor_nombre_libre  text,
  comprobante             text,
  fecha                   text not null,
  total                   numeric(14,4) not null,
  estado                  text not null default 'recibida',
  nota                    text,
  metodo_pago             text,
  motivo_anulacion        text,
  fecha_anulacion         text,
  fecha_modificacion      text,
  dispositivo_id          text,
  actualizado_en          timestamptz not null default now(),
  eliminado_en            timestamptz,
  servidor_en             timestamptz not null default clock_timestamp(),
  primary key (negocio_id, id)
);

create table if not exists public.detalle_compra (
  negocio_id      uuid not null references public.negocio(id) on delete cascade,
  id              uuid not null,
  compra_uuid     uuid not null,
  producto_uuid   uuid not null,
  cantidad        numeric(14,4) not null,
  costo_unitario  numeric(14,4) not null,
  subtotal        numeric(14,4) not null,
  descripcion     text,
  unidad          text,
  factor_stock    integer not null default 1,
  actualizado_en  timestamptz not null default now(),
  eliminado_en    timestamptz,
  servidor_en     timestamptz not null default clock_timestamp(),
  primary key (negocio_id, id)
);

do $compras$
declare
  t text;
begin
  foreach t in array array['compra', 'detalle_compra'] loop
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
$compras$;
-- Sin DELETE para nadie: nada se borra de la nube, se marca `eliminado_en`.
