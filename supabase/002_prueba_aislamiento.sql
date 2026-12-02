-- =====================================================================
-- Vende Fácil — Etapa 2a: prueba de aislamiento con negocios falsos
-- Ejecutar en SQL Editor de ITECTDY_TST1, DESPUÉS de 001_base_seguridad.sql.
--
-- Crea 5 usuarios falsos (Ana, Beto, Carla, Dino, Erin) y 2 negocios falsos, y comprueba
-- que ningún negocio ve ni toca los datos del otro, que las invitaciones funcionan y que
-- no se pueden saltar. Al final SIEMPRE termina con un "error" a propósito: eso hace que
-- Postgres deshaga TODO y no quede ningún dato falso. El informe va en el texto del mensaje.
--   - Si empieza con ✅  → todas las pruebas pasaron.
--   - Si empieza con ❌  → alguna falló: copia el informe completo y pásamelo.
--   - Si el error es otro (ej. "relation ... does not exist"), pásame ese texto tal cual.
-- =====================================================================
do $prueba$
declare
  u_ana   uuid := gen_random_uuid();
  u_beto  uuid := gen_random_uuid();
  u_carla uuid := gen_random_uuid();
  u_dino  uuid := gen_random_uuid();
  u_erin  uuid := gen_random_uuid();
  n_ana   uuid;
  n_beto  uuid;
  p_ana   uuid := gen_random_uuid();
  p_beto  uuid := gen_random_uuid();
  p_dino  uuid := gen_random_uuid();
  v_cod   text;
  v_r     jsonb;
  v_n     integer;
  v_txt   text;
  ok      boolean;
  total   integer := 0;
  fallos  integer := 0;
  informe text := '';
begin
  -- ============ 0. Usuarios falsos (como administrador de la base) ============
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, created_at, updated_at)
  select '00000000-0000-0000-0000-000000000000', t.u, 'authenticated', 'authenticated',
         t.n || '-' || substr(t.u::text, 1, 8) || '@prueba.test', '', now(), now(), now()
    from (values (u_ana, 'ana'), (u_beto, 'beto'), (u_carla, 'carla'), (u_dino, 'dino'), (u_erin, 'erin')) as t(u, n);

  -- ============ 1. Crear negocios ============
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  set local role authenticated;
  n_ana := public.crear_negocio('Bodega de Ana', 'Ana');
  select count(*) into v_n from public.negocio;
  ok := (v_n = 1 and exists (select 1 from public.negocio where id = n_ana));
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ana crea su negocio y solo ve ese negocio' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  perform set_config('request.jwt.claims', json_build_object('sub', u_beto, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_beto::text, true);
  n_beto := public.crear_negocio('Bodega de Beto', 'Beto');
  select count(*) into v_n from public.negocio;
  ok := (v_n = 1 and exists (select 1 from public.negocio where id = n_beto));
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto crea su negocio y solo ve ese negocio' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Si ya se ejecutó 003, escribir productos exige multi-celular vigente: se lo damos a los 2 negocios falsos.
  reset role;
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'negocio' and column_name = 'multi_celular_hasta') then
    execute format('update public.negocio set multi_celular_hasta = now() + interval ''30 days'' where id in (%L, %L)', n_ana, n_beto);
  end if;
  set local role authenticated;

  -- ============ 2. Productos: cada uno ve solo los suyos ============
  insert into public.producto (negocio_id, id, nombre, precio_venta, costo) values (n_beto, p_beto, 'Producto de Beto', 3, 2);

  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  insert into public.producto (negocio_id, id, nombre, precio_venta, costo) values (n_ana, p_ana, 'Producto de Ana', 5, 3);
  select count(*) into v_n from public.producto;
  ok := (v_n = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ana ve 1 producto (el suyo), no el de Beto' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  select count(*) into v_n from public.producto where negocio_id = n_beto;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Pedir expresamente los productos del negocio de Beto devuelve 0 filas' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  select count(*) into v_n from public.producto where servidor_en is not null;
  ok := (v_n = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'El servidor sella servidor_en en cada fila' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- ============ 3. Intentos de Ana contra el negocio de Beto (todos deben fallar) ============
  begin
    insert into public.producto (negocio_id, id, nombre, precio_venta, costo) values (n_beto, gen_random_uuid(), 'Intruso', 1, 1);
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ana NO puede insertar un producto en el negocio de Beto' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  update public.producto set nombre = 'HACKEADO' where id = p_beto;
  get diagnostics v_n = row_count;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ana NO puede modificar el producto de Beto (0 filas afectadas)' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  begin
    delete from public.producto where id = p_ana;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Nadie puede borrar productos (solo se marcan como eliminados)' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  begin
    update public.producto set negocio_id = n_beto where id = p_ana;
    ok := false;
  exception when others then ok := (sqlstate in ('42501', 'P0001'));
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ana NO puede mover su producto al negocio de Beto' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  update public.negocio set nombre = 'HACKEADO' where id = n_beto;
  get diagnostics v_n = row_count;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ana NO puede renombrar el negocio de Beto' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  select count(*) into v_n from public.miembro_negocio where negocio_id = n_beto;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ana NO ve los miembros del negocio de Beto' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- ============ 4. Sin sesión (anon) no se puede nada ============
  begin
    set local role anon;
    perform 1 from public.producto limit 1;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  set local role authenticated;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Sin sesión (anon) no puede leer productos' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- ============ 5. Carla: cuenta sin negocio ============
  perform set_config('request.jwt.claims', json_build_object('sub', u_carla, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_carla::text, true);
  select (select count(*) from public.producto) + (select count(*) from public.negocio) + (select count(*) from public.miembro_negocio) into v_n;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Carla (sin negocio) no ve ningún producto, negocio ni miembro' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    insert into public.producto (negocio_id, id, nombre, precio_venta, costo) values (n_ana, gen_random_uuid(), 'Intruso', 1, 1);
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Carla NO puede insertar productos en un negocio ajeno' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    v_txt := public.crear_invitacion(n_ana);
    ok := false;
  exception when others then ok := (sqlstate = 'P0001');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Carla NO puede crear invitaciones al negocio de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- ============ 6. Invitaciones ============
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  v_cod := public.crear_invitacion(n_ana, 'estandar', 7);
  ok := (v_cod ~ '^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ana (administradora) crea un código con formato XXXX-XXXX-XXXX' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  perform set_config('request.jwt.claims', json_build_object('sub', u_beto, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_beto::text, true);
  begin
    v_txt := public.crear_invitacion(n_ana);
    ok := false;
  exception when others then ok := (sqlstate = 'P0001');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto (administrador de OTRO negocio) NO puede invitar al negocio de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  select count(*) into v_n from public.invitacion;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Beto NO ve las invitaciones del negocio de Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  reset role;
  select count(*) into v_n from public.invitacion where codigo_hash = replace(v_cod, '-', '') or codigo_hash like '%' || replace(v_cod, '-', '') || '%';
  ok := (v_n = 0 and (select min(char_length(codigo_hash)) from public.invitacion) = 64);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'El código NO se guarda en claro (solo su huella de 64 caracteres)' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  set local role authenticated;

  -- Carla falla 5 veces y queda bloqueada (aunque luego use el código bueno)
  perform set_config('request.jwt.claims', json_build_object('sub', u_carla, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_carla::text, true);
  ok := true;
  for i in 1..5 loop
    v_r := public.unirse_con_codigo('AAAA-BBBB-CCC' || i, 'Carla');
    ok := ok and (v_r ->> 'ok') = 'false' and (v_r ->> 'motivo') = 'codigo_invalido';
  end loop;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Carla: 5 códigos falsos son rechazados sin error técnico' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  v_r := public.unirse_con_codigo(v_cod, 'Carla');
  ok := ((v_r ->> 'ok') = 'false' and (v_r ->> 'motivo') = 'bloqueado');
  select count(*) into v_n from public.negocio;
  ok := ok and v_n = 0;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Carla queda bloqueada tras 5 fallos y no entra ni con el código bueno' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- Dino se une con el código (escrito en minúsculas y con espacios: se normaliza)
  perform set_config('request.jwt.claims', json_build_object('sub', u_dino, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_dino::text, true);
  v_r := public.unirse_con_codigo(' ' || lower(v_cod) || ' ', 'Dino');
  ok := ((v_r ->> 'ok') = 'true' and (v_r ->> 'rol') = 'estandar' and (v_r ->> 'negocio_id') = n_ana::text);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Dino se une con el código y queda como trabajador estándar' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  select count(*) into v_n from public.producto;
  ok := (v_n = 1 and exists (select 1 from public.producto where id = p_ana));
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Dino ve los productos de Ana y no los de Beto' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- El código ya usado no sirve otra vez
  perform set_config('request.jwt.claims', json_build_object('sub', u_erin, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_erin::text, true);
  v_r := public.unirse_con_codigo(v_cod, 'Erin');
  ok := ((v_r ->> 'ok') = 'false' and (v_r ->> 'motivo') = 'codigo_invalido');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Un código ya usado no sirve para otra persona' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- ============ 7. Lo que NO puede hacer un trabajador estándar ============
  perform set_config('request.jwt.claims', json_build_object('sub', u_dino, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_dino::text, true);
  begin
    v_txt := public.crear_invitacion(n_ana);
    ok := false;
  exception when others then ok := (sqlstate = 'P0001');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Dino (estándar) NO puede crear invitaciones' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  update public.miembro_negocio set rol = 'administrador' where usuario_id = u_dino;
  get diagnostics v_n = row_count;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Dino (estándar) NO puede ascenderse a administrador' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  update public.negocio set nombre = 'HACKEADO' where id = n_ana;
  get diagnostics v_n = row_count;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Dino (estándar) NO puede renombrar el negocio' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  select count(*) into v_n from public.invitacion;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Dino (estándar) NO ve las invitaciones' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  insert into public.producto (negocio_id, id, nombre, precio_venta, costo) values (n_ana, p_dino, 'Producto de Dino', 1, 1);
  select count(*) into v_n from public.producto where negocio_id = n_ana;
  ok := (v_n = 2);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Dino (estándar) SÍ puede agregar productos (por ahora todos los miembros escriben)' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- ============ 8. Administradores: rol, último administrador y desactivar ============
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  begin
    update public.miembro_negocio set usuario_id = u_carla where usuario_id = u_dino;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ni un administrador puede reasignar la cuenta de un miembro a otra persona' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    update public.miembro_negocio set activo = false where usuario_id = u_ana and negocio_id = n_ana;
    ok := false;
  exception when others then ok := (sqlstate = 'P0001');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'No se puede desactivar al ÚLTIMO administrador' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  begin
    update public.miembro_negocio set rol = 'estandar' where usuario_id = u_ana and negocio_id = n_ana;
    ok := false;
  exception when others then ok := (sqlstate = 'P0001');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'No se puede quitar el rol al ÚLTIMO administrador' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  update public.miembro_negocio set rol = 'administrador' where usuario_id = u_dino and negocio_id = n_ana;
  get diagnostics v_n = row_count;
  ok := (v_n = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ana asciende a Dino a administrador' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  update public.miembro_negocio set rol = 'estandar' where usuario_id = u_ana and negocio_id = n_ana;
  get diagnostics v_n = row_count;
  ok := (v_n = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Con otro administrador, Ana ya puede dejar de serlo' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  perform set_config('request.jwt.claims', json_build_object('sub', u_dino, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_dino::text, true);
  update public.miembro_negocio set rol = 'administrador' where usuario_id = u_ana and negocio_id = n_ana;
  get diagnostics v_n = row_count;
  ok := (v_n = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Dino (ya administrador) devuelve el rol a Ana' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  update public.miembro_negocio set activo = false where usuario_id = u_dino and negocio_id = n_ana;
  get diagnostics v_n = row_count;
  ok := (v_n = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ana desactiva a Dino' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  perform set_config('request.jwt.claims', json_build_object('sub', u_dino, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_dino::text, true);
  select (select count(*) from public.producto) + (select count(*) from public.negocio) into v_n;
  ok := (v_n = 0);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Dino desactivado pierde el acceso a todo el negocio al instante' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- ============ 9. Invitaciones vencidas, revocadas y de administrador ============
  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  v_cod := public.crear_invitacion(n_ana, 'estandar', 1);
  reset role;
  update public.invitacion set vence_en = now() - interval '1 hour' where negocio_id = n_ana and usado_en is null;
  set local role authenticated;
  perform set_config('request.jwt.claims', json_build_object('sub', u_erin, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_erin::text, true);
  v_r := public.unirse_con_codigo(v_cod, 'Erin');
  ok := ((v_r ->> 'ok') = 'false');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Un código vencido no sirve' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  v_cod := public.crear_invitacion(n_ana, 'estandar', 7);
  begin
    update public.invitacion set vence_en = now() + interval '365 days' where negocio_id = n_ana;
    ok := false;
  exception when others then ok := (sqlstate = '42501');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ana NO puede alargar el vencimiento de una invitación (solo revocarla)' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  update public.invitacion set revocada = true where negocio_id = n_ana and usado_en is null and not revocada;
  get diagnostics v_n = row_count;
  ok := (v_n >= 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Ana revoca una invitación' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;
  perform set_config('request.jwt.claims', json_build_object('sub', u_erin, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_erin::text, true);
  v_r := public.unirse_con_codigo(v_cod, 'Erin');
  ok := ((v_r ->> 'ok') = 'false');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Una invitación revocada no sirve' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  perform set_config('request.jwt.claims', json_build_object('sub', u_ana, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_ana::text, true);
  v_cod := public.crear_invitacion(n_ana, 'administrador', 7);
  perform set_config('request.jwt.claims', json_build_object('sub', u_erin, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_erin::text, true);
  v_r := public.unirse_con_codigo(v_cod, 'Erin');
  ok := ((v_r ->> 'ok') = 'true' and (v_r ->> 'rol') = 'administrador');
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Una invitación de administrador deja a Erin como administradora' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- ============ 10. Límite de negocios por cuenta ============
  perform set_config('request.jwt.claims', json_build_object('sub', u_carla, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_carla::text, true);
  perform public.crear_negocio('Negocio 1 de Carla', 'Carla');
  perform public.crear_negocio('Negocio 2 de Carla', 'Carla');
  perform public.crear_negocio('Negocio 3 de Carla', 'Carla');
  begin
    perform public.crear_negocio('Negocio 4 de Carla', 'Carla');
    ok := false;
  exception when others then ok := (sqlstate = 'P0001');
  end;
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Una cuenta no puede crear más de 3 negocios' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  -- ============ 11. Al final, los datos de Beto siguen intactos ============
  perform set_config('request.jwt.claims', json_build_object('sub', u_beto, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', u_beto::text, true);
  ok := ((select nombre from public.producto where id = p_beto) = 'Producto de Beto'
         and (select nombre from public.negocio where id = n_beto) = 'Bodega de Beto'
         and (select count(*) from public.producto) = 1);
  total := total + 1; informe := informe || case when ok then '✅ ' else '❌ ' end || 'Después de todos los ataques, el negocio de Beto sigue intacto' || E'\n'; fallos := fallos + case when ok then 0 else 1 end;

  reset role;

  -- ============ Informe (el "error" final es a propósito: deshace todos los datos falsos) ============
  if fallos = 0 then
    raise exception E'✅ TODAS LAS PRUEBAS PASARON (% de %). No se guardó ningún dato falso (este mensaje rojo es a propósito).\n\n%', total, total, informe;
  else
    raise exception E'❌ FALLARON % DE % PRUEBAS. No se guardó ningún dato falso. Copia este informe completo:\n\n%', fallos, total, informe;
  end if;
end
$prueba$;
