-- =====================================================================
-- Vende Fácil — Etapa 4c: prueba de compras en la nube
-- Ejecutar en SQL Editor de ITECTDY_TST1, DESPUÉS de 011_compras.sql.
-- Igual que las otras pruebas: termina con un "error" a propósito (deshace todo). ✅ = pasó, ❌ = falló.
-- =====================================================================
do $prueba$
declare
  u_ana   uuid := gen_random_uuid();
  u_beto  uuid := gen_random_uuid();
  n_ana   uuid;
  n_beto  uuid;
  cmp     uuid := gen_random_uuid();
  lin     uuid := gen_random_uuid();
  prod    uuid := gen_random_uuid();
  v_n     integer;
  v_txt   text;
  v_s1    timestamptz;
  v_s2    timestamptz;
  ok      boolean;
  total   integer := 0;
  fallos  integer := 0;
  informe text := '';
begin
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
  select '00000000-0000-0000-0000-000000000000', t.u, 'authenticated', 'authenticated',
         t.n || '-' || substr(t.u::text, 1, 8) || '@prueba.test', '', now(), now(), now()
    from (values (u_ana, 'ana'), (u_beto, 'beto')) as t(u, n);

  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  set local role authenticated;
  n_ana := public.crear_negocio('Bodega de Ana', 'Ana');
  perform set_config('request.jwt.claims', json_build_object('sub', u_beto, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_beto::text, true);
  n_beto := public.crear_negocio('Bodega de Beto', 'Beto');

  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  begin
    insert into public.compra (negocio_id, id, fecha, total) values (n_ana, cmp, '2026-11-28 10:00:00', 100);
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Sin multi-celular NO se guardan compras' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  reset role;
  update public.negocio set multi_celular_hasta = now() + interval '30 days' where id in (n_ana, n_beto);
  set local role authenticated;

  insert into public.compra (negocio_id, id, fecha, total, metodo_pago, dispositivo_id, actualizado_en) values (n_ana, cmp, '2026-11-28 10:00:00', 100, 'efectivo', 'DISP-A', now());
  insert into public.detalle_compra (negocio_id, id, compra_uuid, producto_uuid, cantidad, costo_unitario, subtotal)
    values (n_ana, lin, cmp, prod, 20, 5, 100);
  select (select count(*) from public.compra) + (select count(*) from public.detalle_compra) into v_n;
  ok := (v_n = 2);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con multi-celular Ana guarda una compra y su línea' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  perform set_config('request.jwt.claims', json_build_object('sub', u_beto, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_beto::text, true);
  select (select count(*) from public.compra) + (select count(*) from public.detalle_compra) into v_n;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO ve las compras de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    insert into public.detalle_compra (negocio_id, id, compra_uuid, producto_uuid, cantidad, costo_unitario, subtotal)
      values (n_ana, gen_random_uuid(), cmp, prod, 1, 1, 1);
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO puede agregar líneas a una compra de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  update public.detalle_compra set eliminado_en = now(), actualizado_en = now() where id = lin;
  get diagnostics v_n = row_count;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO puede marcar como eliminada una línea de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  begin
    delete from public.detalle_compra where id = lin;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Una línea NO se puede borrar de verdad' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Borrar una línea = marcarla (así lo hace la sincronización)
  select servidor_en into v_s1 from public.detalle_compra where id = lin;
  update public.detalle_compra set eliminado_en = now(), actualizado_en = now() + interval '1 second'
   where negocio_id = n_ana and id in (lin);
  get diagnostics v_n = row_count;
  select servidor_en into v_s2 from public.detalle_compra where id = lin;
  ok := (v_n = 1 and (select eliminado_en is not null from public.detalle_compra where id = lin) and v_s2 > v_s1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Marcar una línea como eliminada se guarda y los demás celulares lo bajarán' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  update public.detalle_compra set eliminado_en = null, actualizado_en = now() - interval '1 day' where id = lin;
  ok := ((select eliminado_en is not null from public.detalle_compra where id = lin));
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Una versión más VIEJA no «des-elimina» la línea' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Compra: «gana el último» (modificar y anular)
  select servidor_en into v_s1 from public.compra where id = cmp;
  insert into public.compra (negocio_id, id, fecha, total, estado, actualizado_en)
    values (n_ana, cmp, '2026-11-28 10:00:00', 1, 'anulada', now() - interval '1 day')
    on conflict (negocio_id, id) do update set total = excluded.total, estado = excluded.estado, actualizado_en = excluded.actualizado_en;
  select estado, servidor_en into v_txt, v_s2 from public.compra where id = cmp;
  ok := (v_txt = 'recibida' and v_s1 = v_s2);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Una versión más VIEJA de la compra se ignora' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  insert into public.compra (negocio_id, id, fecha, total, estado, motivo_anulacion, actualizado_en)
    values (n_ana, cmp, '2026-11-28 10:00:00', 100, 'anulada', 'Error de pedido', now() + interval '1 minute')
    on conflict (negocio_id, id) do update set estado = excluded.estado, motivo_anulacion = excluded.motivo_anulacion, actualizado_en = excluded.actualizado_en;
  ok := ((select estado from public.compra where id = cmp) = 'anulada' and (select servidor_en from public.compra where id = cmp) > v_s1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Anular una compra (versión más NUEVA) se aplica y los demás celulares la bajarán' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  reset role;
  update public.negocio set multi_celular_hasta = now() - interval '1 day' where id = n_ana;
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  begin
    update public.compra set nota = 'vencido' where id = cmp;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con multi-celular vencido NO se pueden cambiar compras' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  select count(*) into v_n from public.compra;
  ok := (v_n = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con multi-celular vencido SÍ se pueden leer' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  reset role;
  if fallos = 0 then
    raise exception E'✅ TODAS LAS PRUEBAS PASARON (% de %). No se guardó ningún dato falso (este mensaje rojo es a propósito).\n\n%', total, total, informe;
  else
    raise exception E'❌ FALLARON % DE % PRUEBAS. No se guardó ningún dato falso. Copia este informe completo:\n\n%', fallos, total, informe;
  end if;
end
$prueba$;
