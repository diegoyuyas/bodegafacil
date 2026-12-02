-- =====================================================================
-- Vende Fácil — Etapa 4b: prueba de fiados en la nube
-- Ejecutar en SQL Editor de ITECTDY_TST1, DESPUÉS de 009_fiados.sql.
-- Igual que las otras pruebas: termina con un "error" a propósito (deshace todo). ✅ = pasó, ❌ = falló.
-- =====================================================================
do $prueba$
declare
  u_ana   uuid := gen_random_uuid();
  u_beto  uuid := gen_random_uuid();
  n_ana   uuid;
  n_beto  uuid;
  cli     uuid := gen_random_uuid();
  deu     uuid := gen_random_uuid();
  pg1     uuid := gen_random_uuid();
  pg2     uuid := gen_random_uuid();
  bit     uuid := gen_random_uuid();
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

  -- Sin multi-celular no se escribe
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  begin
    insert into public.deuda_cliente (negocio_id, id, cliente_uuid, monto, fecha) values (n_ana, deu, cli, 50, '2026-11-28 10:00:00');
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Sin multi-celular NO se guardan deudas' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  reset role;
  update public.negocio set multi_celular_hasta = now() + interval '30 days' where id in (n_ana, n_beto);
  set local role authenticated;

  insert into public.deuda_cliente (negocio_id, id, cliente_uuid, monto, ajuste_base, fecha) values (n_ana, deu, cli, 50, 10, '2026-11-28 10:00:00');
  insert into public.pago_deuda (negocio_id, id, cliente_uuid, deuda_uuid, monto, metodo_pago, abono_uuid, fecha, actualizado_en)
    values (n_ana, pg1, cli, deu, 20, 'efectivo', pg1, '2026-11-28 11:00:00', now());
  insert into public.pago_deuda (negocio_id, id, cliente_uuid, deuda_uuid, monto, metodo_pago, abono_uuid, fecha, actualizado_en)
    values (n_ana, pg2, cli, deu, 5, 'efectivo', pg1, '2026-11-28 11:00:00', now());
  insert into public.bitacora_anulacion_pago (negocio_id, id, cliente_uuid, cliente_nombre, monto, metodo_pago, fecha_pago, motivo, detalle, fecha_anulacion)
    values (n_ana, bit, cli, 'Cliente Uno', 25, 'efectivo', '2026-11-28 11:00:00', 'Error', 'V-1 +25.00', '2026-11-28 12:00:00');
  update public.cliente set fecha_compromiso = null where false;  -- las columnas nuevas existen
  select (select count(*) from public.deuda_cliente) + (select count(*) from public.pago_deuda) + (select count(*) from public.bitacora_anulacion_pago) into v_n;
  ok := (v_n = 4);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con multi-celular Ana guarda deuda, 2 porciones de abono y bitácora' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  select ajuste_base::text into v_txt from public.deuda_cliente where id = deu;
  ok := (v_txt = '10.0000');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'El ajuste base de la deuda (datos antiguos) se guarda' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Aislamiento
  perform set_config('request.jwt.claims', json_build_object('sub', u_beto, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_beto::text, true);
  select (select count(*) from public.deuda_cliente) + (select count(*) from public.pago_deuda) + (select count(*) from public.bitacora_anulacion_pago) into v_n;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO ve las deudas, pagos ni bitácora de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    insert into public.pago_deuda (negocio_id, id, cliente_uuid, monto, metodo_pago, fecha) values (n_ana, gen_random_uuid(), cli, 1, 'efectivo', '2026-11-28 13:00:00');
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO puede registrar pagos en el negocio de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  update public.pago_deuda set anulado = true where id = pg1;
  get diagnostics v_n = row_count;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO puede anular pagos de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Deuda y bitácora: no se modifican
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  begin
    update public.deuda_cliente set monto = 1 where id = deu;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'El monto de una deuda NO se puede modificar' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    delete from public.bitacora_anulacion_pago where id = bit;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'La bitácora de anulaciones NO se puede borrar' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  insert into public.deuda_cliente (negocio_id, id, cliente_uuid, monto, fecha) values (n_ana, deu, cli, 999, '2026-11-28 10:00:00')
    on conflict (negocio_id, id) do nothing;
  select monto::text into v_txt from public.deuda_cliente where id = deu;
  ok := (v_txt = '50.0000');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Reenviar una deuda ya subida se ignora' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Anular un pago: «gana el último»
  select servidor_en into v_s1 from public.pago_deuda where id = pg1;
  insert into public.pago_deuda (negocio_id, id, cliente_uuid, monto, metodo_pago, fecha, anulado, actualizado_en)
    values (n_ana, pg1, cli, 20, 'efectivo', '2026-11-28 11:00:00', true, now() - interval '1 day')
    on conflict (negocio_id, id) do update set anulado = excluded.anulado, actualizado_en = excluded.actualizado_en;
  select servidor_en into v_s2 from public.pago_deuda where id = pg1;
  ok := (not (select anulado from public.pago_deuda where id = pg1) and v_s1 = v_s2);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Una versión más VIEJA del pago se ignora' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  insert into public.pago_deuda (negocio_id, id, cliente_uuid, monto, metodo_pago, fecha, anulado, motivo_anulacion, actualizado_en)
    values (n_ana, pg1, cli, 20, 'efectivo', '2026-11-28 11:00:00', true, 'Error de cobro', now() + interval '1 minute')
    on conflict (negocio_id, id) do update set anulado = excluded.anulado, motivo_anulacion = excluded.motivo_anulacion, actualizado_en = excluded.actualizado_en;
  ok := ((select anulado from public.pago_deuda where id = pg1) and (select servidor_en from public.pago_deuda where id = pg1) > v_s1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Anular un pago (versión más NUEVA) se aplica y los demás celulares lo bajarán' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Columnas nuevas de cliente y de caja
  insert into public.cliente (negocio_id, id, nombre, fecha_compromiso, ultimo_recordatorio_en) values (n_ana, cli, 'Cliente Uno', '2026-12-15', '2026-11-28 09:00:00');
  select fecha_compromiso into v_txt from public.cliente where id = cli;
  ok := (v_txt = '2026-12-15');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'El cliente guarda su fecha de compromiso y su último recordatorio' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  insert into public.movimiento_caja (negocio_id, id, tipo, monto, concepto, abono_uuid, fecha_hora) values (n_ana, gen_random_uuid(), 'ingreso', 25, 'Pago de deuda', pg1, '2026-11-28 11:00:00');
  select count(*) into v_n from public.movimiento_caja where abono_uuid = pg1;
  ok := (v_n = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'El cobro en caja guarda a qué abono corresponde' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  reset role;
  if fallos = 0 then
    raise exception E'✅ TODAS LAS PRUEBAS PASARON (% de %). No se guardó ningún dato falso (este mensaje rojo es a propósito).\n\n%', total, total, informe;
  else
    raise exception E'❌ FALLARON % DE % PRUEBAS. No se guardó ningún dato falso. Copia este informe completo:\n\n%', fallos, total, informe;
  end if;
end
$prueba$;
