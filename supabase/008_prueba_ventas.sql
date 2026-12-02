-- =====================================================================
-- Vende Fácil — Etapa 4a: prueba de ventas, kardex, caja y reserva de series en la nube
-- Ejecutar en SQL Editor de ITECTDY_TST1, DESPUÉS de 007_ventas.sql.
-- Igual que las otras pruebas: termina con un "error" a propósito (deshace todo). ✅ = pasó, ❌ = falló.
-- =====================================================================
do $prueba$
declare
  u_ana   uuid := gen_random_uuid();
  u_beto  uuid := gen_random_uuid();
  u_dino  uuid := gen_random_uuid();
  n_ana   uuid;
  n_beto  uuid;
  p1      uuid := gen_random_uuid();
  v1      uuid := gen_random_uuid();
  d1      uuid := gen_random_uuid();
  m1      uuid := gen_random_uuid();
  c1      uuid := gen_random_uuid();
  v_n     integer;
  v_txt   text;
  v_s1    timestamptz;
  v_s2    timestamptz;
  v_r     jsonb;
  ok      boolean;
  total   integer := 0;
  fallos  integer := 0;
  informe text := '';
begin
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
  select '00000000-0000-0000-0000-000000000000', t.u, 'authenticated', 'authenticated',
         t.n || '-' || substr(t.u::text, 1, 8) || '@prueba.test', '', now(), now(), now()
    from (values (u_ana, 'ana'), (u_beto, 'beto'), (u_dino, 'dino')) as t(u, n);

  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  set local role authenticated;
  n_ana := public.crear_negocio('Bodega de Ana', 'Ana');
  perform set_config('request.jwt.claims', json_build_object('sub', u_beto, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_beto::text, true);
  n_beto := public.crear_negocio('Bodega de Beto', 'Beto');

  reset role;
  insert into public.miembro_negocio (negocio_id, usuario_id, rol, nombre) values (n_ana, u_dino, 'estandar', 'Dino');
  set local role authenticated;

  -- Sin multi-celular no se escribe
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  begin
    insert into public.venta (negocio_id, id, fecha_hora, metodo_pago, subtotal, total) values (n_ana, v1, '2026-11-28 10:00:00', 'efectivo', 10, 10);
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Sin multi-celular NO se guardan ventas' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  reset role;
  update public.negocio set multi_celular_hasta = now() + interval '30 days' where id in (n_ana, n_beto);
  set local role authenticated;

  -- Con multi-celular: las 4 tablas
  insert into public.venta (negocio_id, id, fecha_hora, metodo_pago, subtotal, total, serie, numero_comprobante, dispositivo_id, actualizado_en)
    values (n_ana, v1, '2026-11-28 10:00:00', 'efectivo', 10, 10, 'B001', 1, 'DISP-A', now());
  insert into public.detalle_venta (negocio_id, id, venta_uuid, producto_uuid, cantidad, precio_unitario, costo_unitario, subtotal, ganancia_linea)
    values (n_ana, d1, v1, p1, 2, 5, 3, 10, 4);
  insert into public.movimiento_inventario (negocio_id, id, producto_uuid, tipo, cantidad, motivo, venta_uuid, fecha_hora)
    values (n_ana, m1, p1, 'salida', 2, 'venta', v1, '2026-11-28 10:00:00');
  insert into public.movimiento_caja (negocio_id, id, tipo, monto, concepto, venta_uuid, fecha_hora, actualizado_en)
    values (n_ana, c1, 'ingreso', 10, 'Venta', v1, '2026-11-28 10:00:00', now());
  select (select count(*) from public.venta) + (select count(*) from public.detalle_venta)
       + (select count(*) from public.movimiento_inventario) + (select count(*) from public.movimiento_caja) into v_n;
  ok := (v_n = 4);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con multi-celular Ana guarda venta, detalle, kardex y caja' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Aislamiento
  perform set_config('request.jwt.claims', json_build_object('sub', u_beto, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_beto::text, true);
  select (select count(*) from public.venta) + (select count(*) from public.detalle_venta)
       + (select count(*) from public.movimiento_inventario) + (select count(*) from public.movimiento_caja) into v_n;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO ve nada de las ventas, el kardex ni la caja de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    insert into public.movimiento_caja (negocio_id, id, tipo, monto, concepto, fecha_hora) values (n_ana, gen_random_uuid(), 'ingreso', 1, 'Intruso', '2026-11-28 11:00:00');
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO puede meter movimientos de caja en el negocio de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  update public.venta set anulada = true where id = v1;
  get diagnostics v_n = row_count;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO puede anular una venta de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Kardex y detalle: nunca se modifican ni se borran
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  begin
    update public.movimiento_inventario set cantidad = 99 where id = m1;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Un movimiento de kardex NO se puede modificar' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    delete from public.detalle_venta where id = d1;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Una línea de venta NO se puede borrar' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  insert into public.movimiento_inventario (negocio_id, id, producto_uuid, tipo, cantidad, motivo, fecha_hora)
    values (n_ana, m1, p1, 'salida', 50, 'reenvío', '2026-11-28 12:00:00')
    on conflict (negocio_id, id) do nothing;
  select cantidad::text into v_txt from public.movimiento_inventario where id = m1;
  ok := (v_txt = '2.0000');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Reenviar un movimiento ya subido se ignora (no se duplica ni cambia)' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    insert into public.movimiento_inventario (negocio_id, id, producto_uuid, tipo, cantidad, motivo, fecha_hora)
      values (n_ana, gen_random_uuid(), p1, 'invento', 1, 'x', '2026-11-28 12:00:00');
    ok := false;
  exception when others then ok := (sqlstate = '23514');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Un tipo de movimiento inválido se rechaza' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Venta: «gana el último» (anular es una modificación)
  select servidor_en into v_s1 from public.venta where id = v1;
  insert into public.venta (negocio_id, id, fecha_hora, metodo_pago, subtotal, total, anulada, actualizado_en)
    values (n_ana, v1, '2026-11-28 10:00:00', 'efectivo', 10, 10, true, now() - interval '1 day')
    on conflict (negocio_id, id) do update set anulada = excluded.anulada, actualizado_en = excluded.actualizado_en;
  select servidor_en into v_s2 from public.venta where id = v1;
  ok := (not (select anulada from public.venta where id = v1) and v_s1 = v_s2);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Una versión más VIEJA de la venta se ignora' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  insert into public.venta (negocio_id, id, fecha_hora, metodo_pago, subtotal, total, anulada, motivo_anulacion, actualizado_en)
    values (n_ana, v1, '2026-11-28 10:00:00', 'efectivo', 10, 10, true, 'Error de cobro', now() + interval '1 minute')
    on conflict (negocio_id, id) do update set anulada = excluded.anulada, motivo_anulacion = excluded.motivo_anulacion, actualizado_en = excluded.actualizado_en;
  ok := ((select anulada from public.venta where id = v1) and (select servidor_en from public.venta where id = v1) > v_s1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Anular una venta (versión más NUEVA) se aplica y los demás celulares la bajarán' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Reserva de series
  v_r := public.reclamar_serie(n_ana, 'boleta', 'b001', 'DISP-A');
  ok := ((v_r ->> 'ok') = 'true');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'El celular A reserva la serie B001 (se guarda en mayúsculas)' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  v_r := public.reclamar_serie(n_ana, 'boleta', 'B001', 'DISP-A');
  ok := ((v_r ->> 'ok') = 'true');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Reservarla otra vez desde el mismo celular sigue siendo válido' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  perform set_config('request.jwt.claims', json_build_object('sub', u_dino, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_dino::text, true);
  v_r := public.reclamar_serie(n_ana, 'boleta', 'B001', 'DISP-B');
  ok := ((v_r ->> 'ok') = 'false' and (v_r ->> 'motivo') = 'ocupada');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Otro celular del mismo negocio NO puede reservar B001' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  v_r := public.reclamar_serie(n_ana, 'boleta', 'B002', 'DISP-B');
  ok := ((v_r ->> 'ok') = 'true');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ese otro celular sí puede reservar B002' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  v_r := public.reclamar_serie(n_ana, 'factura', 'B001', 'DISP-B');
  ok := ((v_r ->> 'ok') = 'true');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'La misma serie en otro TIPO de comprobante es otra serie' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  perform set_config('request.jwt.claims', json_build_object('sub', u_beto, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_beto::text, true);
  begin
    v_r := public.reclamar_serie(n_ana, 'boleta', 'B009', 'DISP-X');
    ok := false;
  exception when others then ok := (sqlstate = 'P0001');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO puede reservar series en el negocio de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  v_r := public.reclamar_serie(n_beto, 'boleta', 'B001', 'DISP-Z');
  ok := ((v_r ->> 'ok') = 'true');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Cada negocio tiene sus propias series (Beto puede usar B001)' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  select count(*) into v_n from public.serie_reservada;
  ok := (v_n = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto solo ve las series reservadas de su negocio' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    insert into public.serie_reservada (negocio_id, tipo, serie, dispositivo_id, reservada_por) values (n_beto, 'boleta', 'Z999', 'X', u_beto);
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Las series solo se reservan con reclamar_serie (no con INSERT directo)' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  reset role;
  if fallos = 0 then
    raise exception E'✅ TODAS LAS PRUEBAS PASARON (% de %). No se guardó ningún dato falso (este mensaje rojo es a propósito).\n\n%', total, total, informe;
  else
    raise exception E'❌ FALLARON % DE % PRUEBAS. No se guardó ningún dato falso. Copia este informe completo:\n\n%', fallos, total, informe;
  end if;
end
$prueba$;
