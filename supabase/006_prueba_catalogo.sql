-- =====================================================================
-- Vende Fácil — Etapa 3: prueba de las tablas del catálogo en la nube
-- Ejecutar en SQL Editor de ITECTDY_TST1, DESPUÉS de 005_catalogo.sql.
-- Igual que 002 y 004: termina con un "error" a propósito (deshace todo). ✅ = pasó, ❌ = falló.
-- =====================================================================
do $prueba$
declare
  u_ana   uuid := gen_random_uuid();
  u_beto  uuid := gen_random_uuid();
  n_ana   uuid;
  n_beto  uuid;
  c1      uuid := gen_random_uuid();
  k1      uuid := gen_random_uuid();
  pv1     uuid := gen_random_uuid();
  pr1     uuid := gen_random_uuid();
  v_n     integer;
  v_s1    timestamptz;
  v_s2    timestamptz;
  v_txt   text;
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

  -- Sin multi-celular no se escribe en ninguna tabla del catálogo
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  begin
    insert into public.categoria (negocio_id, id, nombre) values (n_ana, c1, 'Bebidas');
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Sin multi-celular NO se guardan categorías' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  reset role;
  update public.negocio set multi_celular_hasta = now() + interval '30 days' where id in (n_ana, n_beto);
  set local role authenticated;

  -- Con multi-celular: las 3 tablas nuevas
  insert into public.categoria (negocio_id, id, nombre) values (n_ana, c1, 'Bebidas');
  insert into public.cliente   (negocio_id, id, nombre, documento) values (n_ana, k1, 'Cliente Uno', '12345678');
  insert into public.proveedor (negocio_id, id, nombre, ruc) values (n_ana, pv1, 'Proveedor Uno', '20123456789');
  select (select count(*) from public.categoria) + (select count(*) from public.cliente) + (select count(*) from public.proveedor) into v_n;
  ok := (v_n = 3);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con multi-celular Ana guarda categoría, cliente y proveedor' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Aislamiento
  perform set_config('request.jwt.claims', json_build_object('sub', u_beto, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_beto::text, true);
  select (select count(*) from public.categoria) + (select count(*) from public.cliente) + (select count(*) from public.proveedor) into v_n;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO ve nada del catálogo de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    insert into public.cliente (negocio_id, id, nombre) values (n_ana, gen_random_uuid(), 'Intruso');
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO puede insertar clientes en el negocio de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  update public.proveedor set nombre = 'HACKEADO' where id = pv1;
  get diagnostics v_n = row_count;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO puede modificar proveedores de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    delete from public.categoria where id = c1;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Nadie puede borrar categorías' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- «Gana el último» (como lo hará la app: un solo upsert por fila)
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  select servidor_en into v_s1 from public.cliente where id = k1;
  insert into public.cliente (negocio_id, id, nombre, actualizado_en)
    values (n_ana, k1, 'Cliente VIEJO', now() - interval '1 day')
    on conflict (negocio_id, id) do update set nombre = excluded.nombre, actualizado_en = excluded.actualizado_en;
  select nombre, servidor_en into v_txt, v_s2 from public.cliente where id = k1;
  ok := (v_txt = 'Cliente Uno' and v_s2 = v_s1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Una escritura más VIEJA se ignora (el nombre y servidor_en no cambian)' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  insert into public.cliente (negocio_id, id, nombre, actualizado_en)
    values (n_ana, k1, 'Cliente NUEVO', now() + interval '1 minute')
    on conflict (negocio_id, id) do update set nombre = excluded.nombre, actualizado_en = excluded.actualizado_en;
  select nombre, servidor_en into v_txt, v_s2 from public.cliente where id = k1;
  ok := (v_txt = 'Cliente NUEVO' and v_s2 > v_s1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Una escritura más NUEVA se aplica y servidor_en avanza' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  select servidor_en into v_s1 from public.cliente where id = k1;
  insert into public.cliente (negocio_id, id, nombre, actualizado_en)
    select negocio_id, id, 'Empate', actualizado_en from public.cliente where id = k1
    on conflict (negocio_id, id) do update set nombre = excluded.nombre, actualizado_en = excluded.actualizado_en;
  select nombre, servidor_en into v_txt, v_s2 from public.cliente where id = k1;
  ok := (v_txt = 'Empate' and v_s2 > v_s1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con la MISMA fecha gana el último que llega (y los demás celulares lo bajarán)' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Producto (ya existía): mismo comportamiento
  insert into public.producto (negocio_id, id, nombre, precio_venta, costo, actualizado_en)
    values (n_ana, pr1, 'Arroz', 5, 3, now());
  insert into public.producto (negocio_id, id, nombre, precio_venta, costo, actualizado_en)
    values (n_ana, pr1, 'Arroz VIEJO', 9, 9, now() - interval '1 day')
    on conflict (negocio_id, id) do update set nombre = excluded.nombre, precio_venta = excluded.precio_venta, actualizado_en = excluded.actualizado_en;
  select nombre into v_txt from public.producto where id = pr1;
  ok := (v_txt = 'Arroz');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'En productos también se ignora lo más viejo' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Vencido: se lee, no se escribe
  reset role;
  update public.negocio set multi_celular_hasta = now() - interval '1 day' where id = n_ana;
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  select count(*) into v_n from public.cliente;
  ok := (v_n = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con multi-celular vencido SÍ se pueden leer los clientes' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    insert into public.cliente (negocio_id, id, nombre, actualizado_en)
      values (n_ana, k1, 'Vencido', now() + interval '1 hour')
      on conflict (negocio_id, id) do update set nombre = excluded.nombre, actualizado_en = excluded.actualizado_en;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con multi-celular vencido NO se pueden subir cambios' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  reset role;
  if fallos = 0 then
    raise exception E'✅ TODAS LAS PRUEBAS PASARON (% de %). No se guardó ningún dato falso (este mensaje rojo es a propósito).\n\n%', total, total, informe;
  else
    raise exception E'❌ FALLARON % DE % PRUEBAS. No se guardó ningún dato falso. Copia este informe completo:\n\n%', fallos, total, informe;
  end if;
end
$prueba$;
