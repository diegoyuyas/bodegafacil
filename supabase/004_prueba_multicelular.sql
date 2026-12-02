-- =====================================================================
-- Vende Fácil — Etapa 2b: prueba del permiso multi-celular y del código de negocio
-- Ejecutar en SQL Editor de ITECTDY_TST1, DESPUÉS de 003_multicelular.sql.
-- Igual que 002: termina con un "error" a propósito (deshace todo). ✅ = pasó, ❌ = falló.
-- =====================================================================
do $prueba$
declare
  u_ana   uuid := gen_random_uuid();
  u_beto  uuid := gen_random_uuid();
  n_ana   uuid;
  n_beto  uuid;
  p1      uuid := gen_random_uuid();
  p2      uuid := gen_random_uuid();
  v_n     integer;
  v_c1    text;
  v_c2    text;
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

  -- Código de negocio
  select codigo into v_c2 from public.negocio where id = n_beto;
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  select codigo into v_c1 from public.negocio where id = n_ana;
  ok := (v_c1 ~ '^[0-9A-F]{6}$' and v_c2 ~ '^[0-9A-F]{6}$' and v_c1 <> v_c2);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Cada negocio recibe un código de 6 caracteres distinto' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  begin
    update public.negocio set codigo = 'AAAAAA' where id = n_ana;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Nadie puede cambiar el código del negocio desde la app' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  begin
    update public.negocio set multi_celular_hasta = now() + interval '365 days' where id = n_ana;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ni el administrador puede darse multi-celular desde la app' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Sin multi-celular: no se escribe
  begin
    insert into public.producto (negocio_id, id, nombre, precio_venta, costo) values (n_ana, p1, 'Sin permiso', 1, 1);
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Sin multi-celular NO se pueden guardar productos' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Con multi-celular vigente (lo pone el dueño del proyecto, como harás tú a mano)
  reset role;
  update public.negocio set multi_celular_hasta = now() + interval '30 days' where id = n_ana;
  set local role authenticated;
  insert into public.producto (negocio_id, id, nombre, precio_venta, costo) values (n_ana, p1, 'Con permiso', 1, 1);
  select count(*) into v_n from public.producto;
  ok := (v_n = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con multi-celular vigente SÍ se guardan productos' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  update public.producto set nombre = 'Cambiado' where id = p1;
  get diagnostics v_n = row_count;
  ok := (v_n = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con multi-celular vigente SÍ se pueden editar productos' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- El permiso es POR NEGOCIO: el de Beto no lo tiene
  perform set_config('request.jwt.claims', json_build_object('sub', u_beto, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_beto::text, true);
  begin
    insert into public.producto (negocio_id, id, nombre, precio_venta, costo) values (n_beto, p2, 'Beto sin permiso', 1, 1);
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'El permiso es por negocio: el de Ana no sirve para Beto' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Vencido: se puede leer, no escribir
  reset role;
  update public.negocio set multi_celular_hasta = now() - interval '1 day' where id = n_ana;
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  select count(*) into v_n from public.producto;
  ok := (v_n = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con multi-celular vencido SÍ se pueden leer los datos' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    update public.producto set nombre = 'Vencido' where id = p1;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con multi-celular vencido NO se pueden editar productos' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    insert into public.producto (negocio_id, id, nombre, precio_venta, costo) values (n_ana, gen_random_uuid(), 'Vencido', 1, 1);
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con multi-celular vencido NO se pueden crear productos' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  reset role;
  if fallos = 0 then
    raise exception E'✅ TODAS LAS PRUEBAS PASARON (% de %). No se guardó ningún dato falso (este mensaje rojo es a propósito).\n\n%', total, total, informe;
  else
    raise exception E'❌ FALLARON % DE % PRUEBAS. No se guardó ningún dato falso. Copia este informe completo:\n\n%', fallos, total, informe;
  end if;
end
$prueba$;
