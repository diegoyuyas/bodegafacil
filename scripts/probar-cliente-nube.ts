/**
 * Etapa 2b: cliente de la nube y servicio de cuenta, contra un servidor FALSO en memoria
 * (no necesita internet, ni Supabase, ni sql.js).
 * Comprueba cómo se piden las cosas (cabeceras, rutas), la renovación de sesión y los flujos de
 * crear negocio, unirse con código, miembros y errores.
 * Uso: npx tsx scripts/probar-cliente-nube.ts
 */
import { ClienteNube, ErrorNube, type AlmacenSesion, type SesionNube } from '../src/infraestructura/nube/cliente-nube';
import { ServicioCuentaNegocio } from '../src/infraestructura/nube/servicio-cuenta-negocio';
import { traducirErrorNube } from '../src/core/cuenta-negocio';

function afirmar(condicion: boolean, mensaje: string): void {
  if (!condicion) throw new Error(`❌ Falló: ${mensaje}`);
  console.log(`✅ ${mensaje}`);
}

const CONFIG = { url: 'https://falso.supabase.co', claveAnon: 'sb_publishable_FALSA' };

interface Peticion {
  ruta: string;
  metodo: string;
  cabeceras: Record<string, string>;
  cuerpo: Record<string, unknown> | undefined;
}

function crearAlmacen(): AlmacenSesion & { actual: SesionNube | null } {
  const almacen = {
    actual: null as SesionNube | null,
    leer() {
      return almacen.actual;
    },
    guardar(s: SesionNube) {
      almacen.actual = s;
    },
    borrar() {
      almacen.actual = null;
    },
  };
  return almacen;
}

/** Servidor falso: cuentas, sesiones y las pocas tablas/funciones que usa la app. */
function crearServidorFalso() {
  const s = {
    peticiones: [] as Peticion[],
    usuarios: new Map<string, { id: string; clave: string }>(),
    accesos: new Map<string, string>(), // access_token → usuarioId
    refrescos: new Map<string, string>(), // refresh_token → usuarioId
    negocios: [] as { id: string; nombre: string; codigo: string; multi_celular_hasta: string | null }[],
    miembros: [] as { negocio_id: string; usuario_id: string; rol: 'administrador' | 'estandar'; nombre: string; activo: boolean }[],
    invitaciones: [] as { negocio_id: string; codigo: string; rol: 'administrador' | 'estandar'; usada: boolean }[],
    confirmarCorreo: false,
    sinRed: false,
    rechazarRefresco: false,
    rechazarTokenUnaVez: false,
    contador: 0,
    refrescosHechos: 0,
  };
  const nuevoId = (prefijo: string) => `${prefijo}-${++s.contador}`;
  const json = (cuerpo: unknown, estado = 200) => new Response(JSON.stringify(cuerpo), { status: estado, headers: { 'Content-Type': 'application/json' } });

  function abrirSesion(usuarioId: string, correo: string) {
    const acceso = nuevoId('acceso');
    const refresco = nuevoId('refresco');
    s.accesos.set(acceso, usuarioId);
    s.refrescos.set(refresco, usuarioId);
    return { access_token: acceso, refresh_token: refresco, expires_in: 3600, user: { id: usuarioId, email: correo } };
  }

  const llamar = async (entrada: string, init?: RequestInit): Promise<Response> => {
    if (s.sinRed) throw new TypeError('Failed to fetch');
    const url = new URL(entrada);
    const ruta = url.pathname + url.search;
    const metodo = init?.method ?? 'GET';
    const cabeceras = (init?.headers ?? {}) as Record<string, string>;
    const cuerpo = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    s.peticiones.push({ ruta, metodo, cabeceras, cuerpo });

    // ---------- Auth
    if (url.pathname === '/auth/v1/signup') {
      const correo = String(cuerpo?.email);
      if (s.usuarios.has(correo)) return json({ code: 422, error_code: 'user_already_exists', msg: 'User already registered' }, 422);
      const id = nuevoId('usuario');
      s.usuarios.set(correo, { id, clave: String(cuerpo?.password) });
      return s.confirmarCorreo ? json({ id, email: correo }) : json(abrirSesion(id, correo));
    }
    if (url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'password') {
      const u = s.usuarios.get(String(cuerpo?.email));
      if (!u || u.clave !== cuerpo?.password) return json({ code: 400, error_code: 'invalid_credentials', msg: 'Invalid login credentials' }, 400);
      return json(abrirSesion(u.id, String(cuerpo?.email)));
    }
    if (url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'refresh_token') {
      s.refrescosHechos += 1;
      const usuarioId = s.refrescos.get(String(cuerpo?.refresh_token));
      if (!usuarioId || s.rechazarRefresco) return json({ code: 400, error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' }, 400);
      s.refrescos.delete(String(cuerpo?.refresh_token));
      const correo = [...s.usuarios.entries()].find(([, v]) => v.id === usuarioId)?.[0] ?? '';
      return json(abrirSesion(usuarioId, correo));
    }
    if (url.pathname === '/auth/v1/logout') return new Response(null, { status: 204 });

    // ---------- REST (exige sesión)
    const bearer = (cabeceras.Authorization ?? '').replace('Bearer ', '');
    const quien = s.accesos.get(bearer);
    if (!quien || s.rechazarTokenUnaVez) {
      s.rechazarTokenUnaVez = false;
      return json({ code: 'PGRST301', message: 'JWT expired' }, 401);
    }
    const esAdmin = (negocioId: string) => s.miembros.some((m) => m.negocio_id === negocioId && m.usuario_id === quien && m.activo && m.rol === 'administrador');

    if (url.pathname === '/rest/v1/rpc/crear_negocio') {
      const id = nuevoId('negocio');
      s.negocios.push({ id, nombre: String(cuerpo?.p_nombre), codigo: `COD${s.negocios.length}XX`.slice(0, 6), multi_celular_hasta: null });
      s.miembros.push({ negocio_id: id, usuario_id: quien, rol: 'administrador', nombre: String(cuerpo?.p_mi_nombre), activo: true });
      return json(id);
    }
    if (url.pathname === '/rest/v1/rpc/crear_invitacion') {
      const negocioId = String(cuerpo?.p_negocio);
      if (!esAdmin(negocioId)) return json({ code: 'P0001', message: 'Solo un administrador puede invitar.' }, 400);
      const codigo = `A1B2-C3D4-E5F${s.invitaciones.length}`;
      s.invitaciones.push({ negocio_id: negocioId, codigo, rol: cuerpo?.p_rol as 'administrador' | 'estandar', usada: false });
      return json(codigo);
    }
    if (url.pathname === '/rest/v1/rpc/unirse_con_codigo') {
      const limpio = String(cuerpo?.p_codigo).toUpperCase().replace(/[^0-9A-Z]/g, '');
      const inv = s.invitaciones.find((i) => !i.usada && i.codigo.replace(/-/g, '') === limpio);
      if (!inv) return json({ ok: false, motivo: 'codigo_invalido' });
      inv.usada = true;
      s.miembros.push({ negocio_id: inv.negocio_id, usuario_id: quien, rol: inv.rol, nombre: String(cuerpo?.p_nombre), activo: true });
      return json({ ok: true, negocio_id: inv.negocio_id, rol: inv.rol });
    }
    if (url.pathname === '/rest/v1/miembro_negocio' && metodo === 'GET') {
      const sel = url.searchParams.get('select') ?? '';
      if (sel.includes('negocio(')) {
        const mio = s.miembros.find((m) => m.usuario_id === quien && m.activo);
        const negocio = s.negocios.find((n) => n.id === mio?.negocio_id);
        return json(mio && negocio ? [{ rol: mio.rol, nombre: mio.nombre, negocio }] : []);
      }
      const negocioId = (url.searchParams.get('negocio_id') ?? '').replace('eq.', '');
      return json(s.miembros.filter((m) => m.negocio_id === negocioId).map(({ usuario_id, nombre, rol, activo }) => ({ usuario_id, nombre, rol, activo })));
    }
    if (url.pathname === '/rest/v1/miembro_negocio' && metodo === 'PATCH') {
      const negocioId = (url.searchParams.get('negocio_id') ?? '').replace('eq.', '');
      const usuarioId = (url.searchParams.get('usuario_id') ?? '').replace('eq.', '');
      if (!esAdmin(negocioId)) return json([]);
      const fila = s.miembros.find((m) => m.negocio_id === negocioId && m.usuario_id === usuarioId);
      if (!fila) return json([]);
      Object.assign(fila, cuerpo);
      return json([fila]);
    }
    return json({ message: 'ruta no prevista en la prueba' }, 404);
  };

  return { s, llamar };
}

async function capturarError(accion: () => Promise<unknown>): Promise<ErrorNube | null> {
  try {
    await accion();
    return null;
  } catch (error) {
    return error instanceof ErrorNube ? error : new ErrorNube('no_es_error_nube', String(error));
  }
}

async function main() {
  // ===== 1. Crear cuenta e ingresar
  {
    const { s, llamar } = crearServidorFalso();
    const almacen = crearAlmacen();
    const nube = new ClienteNube(CONFIG, almacen, llamar);
    const sesion = await nube.registrar('dueno@gmail.com', 'clave-larga-1');
    const pet = s.peticiones[0];
    afirmar(pet?.ruta === '/auth/v1/signup' && pet.cabeceras.apikey === CONFIG.claveAnon, 'Registrar usa /auth/v1/signup con la clave pública en «apikey»');
    afirmar(pet?.cabeceras.Authorization === undefined, 'Al registrar NO se manda «Authorization» (la clave publishable no es un JWT)');
    afirmar(almacen.actual?.accessToken === sesion.accessToken && sesion.usuarioId.startsWith('usuario-'), 'La sesión queda guardada en el almacén');

    await nube.cerrarSesion();
    afirmar(almacen.actual === null && s.peticiones.at(-1)?.ruta === '/auth/v1/logout', 'Cerrar sesión borra la sesión local y avisa al servidor');

    const malo = await capturarError(() => nube.ingresar('dueno@gmail.com', 'otra-clave'));
    afirmar(malo?.codigo === 'invalid_credentials' && traducirErrorNube(malo) === 'Usuario o contraseña incorrectos.', 'Ingresar con clave mala da «Usuario o contraseña incorrectos.»');
    await nube.ingresar('dueno@gmail.com', 'clave-larga-1');
    afirmar(almacen.actual !== null, 'Ingresar con la clave buena abre la sesión');

    s.confirmarCorreo = true;
    const pendiente = await capturarError(() => nube.registrar('otro@gmail.com', 'clave-larga-1'));
    afirmar(pendiente?.codigo === 'confirmacion_pendiente', 'Si el servidor pide confirmar el correo, se avisa con un error claro');
  }

  // ===== 2. Sesión: renovación, reloj desfasado, sin red
  {
    const { s, llamar } = crearServidorFalso();
    const almacen = crearAlmacen();
    let reloj = 1_800_000_000_000;
    const nube = new ClienteNube(CONFIG, almacen, llamar, () => reloj);
    await nube.registrar('dueno@gmail.com', 'clave-larga-1');
    await nube.rpc('crear_negocio', { p_nombre: 'Bodega', p_mi_nombre: 'Ana' });
    const ultimaRest = () => s.peticiones.filter((p) => p.ruta.startsWith('/rest/')).at(-1);
    afirmar(ultimaRest()?.cabeceras.Authorization === `Bearer ${almacen.actual?.accessToken}` && s.refrescosHechos === 0, 'Las peticiones de datos llevan el token de la persona y, con sesión vigente, no se renueva nada');

    reloj += 3_580_000; // faltan 20 s para vencer: hay que renovar
    const tokenViejo = almacen.actual?.accessToken;
    await Promise.all([nube.seleccionar('miembro_negocio', 'select=usuario_id,nombre,rol,activo&negocio_id=eq.negocio-3'), nube.seleccionar('miembro_negocio', 'select=usuario_id,nombre,rol,activo&negocio_id=eq.negocio-3')]);
    afirmar(s.refrescosHechos === 1, 'Dos peticiones a la vez con el token por vencer renuevan la sesión UNA sola vez');
    afirmar(almacen.actual?.accessToken !== tokenViejo && ultimaRest()?.cabeceras.Authorization === `Bearer ${almacen.actual?.accessToken}`, 'Tras renovar, se usa el token nuevo');

    s.rechazarTokenUnaVez = true;
    await nube.seleccionar('miembro_negocio', 'select=usuario_id,nombre,rol,activo&negocio_id=eq.negocio-3');
    afirmar(s.refrescosHechos === 2, 'Si el servidor dice «token vencido» (reloj mal puesto), se renueva y se reintenta una vez');

    s.sinRed = true;
    reloj += 7_200_000;
    const sinRed = await capturarError(() => nube.seleccionar('miembro_negocio', 'select=usuario_id'));
    afirmar(sinRed?.codigo === 'sin_conexion' && almacen.actual !== null, 'Sin internet al renovar: error de conexión y la sesión se conserva');
    s.sinRed = false;

    s.rechazarRefresco = true;
    reloj += 7_200_000;
    const vencida = await capturarError(() => nube.seleccionar('miembro_negocio', 'select=usuario_id'));
    afirmar(vencida?.codigo === 'sesion_vencida' && almacen.actual === null, 'Si el servidor rechaza renovar, la sesión se borra y se pide ingresar de nuevo');

    const sinSesion = await capturarError(() => nube.rpc('crear_negocio', {}));
    afirmar(sinSesion?.codigo === 'sin_sesion', 'Sin sesión, las peticiones de datos ni salen');
  }

  // ===== 3. Servicio: crear negocio, invitar, unirse, miembros
  {
    const { s, llamar } = crearServidorFalso();
    const dueno = new ServicioCuentaNegocio(new ClienteNube(CONFIG, crearAlmacen(), llamar));
    const info = await dueno.crearNegocioNuevo({ correo: 'dueno@gmail.com', clave: 'clave-larga-1', nombreNegocio: ' Bodega de Ana ', miNombre: ' Ana ' });
    afirmar(info.nombreNegocio === 'Bodega de Ana' && info.miRol === 'administrador' && info.miNombre === 'Ana' && info.codigoNegocio.length === 6, 'Crear negocio: devuelve el negocio con el dueño como administrador');
    afirmar(info.multiCelularHasta === null, 'Un negocio nuevo no tiene multi-celular hasta que se active a mano');

    const codigo = await dueno.crearInvitacion(info.negocioId, 'estandar', 7);
    afirmar(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(codigo), 'Se crea una invitación y se recibe el código en claro');

    // Un trabajador con otro celular (otro almacén de sesión)
    const trabajador = new ServicioCuentaNegocio(new ClienteNube(CONFIG, crearAlmacen(), llamar));
    const malo = await capturarError(() => trabajador.unirseConInvitacion({ correo: 'dino.cod0xx@vendefacil.app', clave: 'clave-dino-1', miNombre: 'Dino', codigoInvitacion: 'ZZZZ-ZZZZ-ZZZZ' }));
    afirmar(malo?.codigo === 'codigo_invalido' && !trabajador.haySesion(), 'Con un código malo no se une y no queda con la sesión abierta');
    const unido = await trabajador.unirseConInvitacion({ correo: 'dino.cod0xx@vendefacil.app', clave: 'clave-dino-1', miNombre: 'Dino', codigoInvitacion: codigo.toLowerCase() });
    afirmar(unido.negocioId === info.negocioId && unido.miRol === 'estandar', 'Reintentando con el código bueno (aunque la cuenta ya existía) se une como trabajador');
    const reuso = new ServicioCuentaNegocio(new ClienteNube(CONFIG, crearAlmacen(), llamar));
    const usado = await capturarError(() => reuso.unirseConInvitacion({ correo: 'erin@gmail.com', clave: 'clave-erin-1', miNombre: 'Erin', codigoInvitacion: codigo }));
    afirmar(usado?.codigo === 'codigo_invalido', 'Un código ya usado no sirve para otra persona');

    const sinPermiso = await capturarError(() => trabajador.crearInvitacion(info.negocioId, 'estandar', 7));
    afirmar(sinPermiso?.codigo === 'P0001' && traducirErrorNube(sinPermiso) === 'Solo un administrador puede invitar.', 'Un trabajador no puede invitar y ve el mensaje del servidor');

    const miembros = await dueno.listarMiembros(info.negocioId);
    afirmar(miembros.length === 2 && miembros.some((m) => m.nombre === 'Dino' && m.rol === 'estandar' && m.activo), 'El administrador ve a los 2 miembros');

    await dueno.cambiarMiembro(info.negocioId, miembros.find((m) => m.nombre === 'Dino')!.usuarioId, { activo: false });
    afirmar(s.miembros.find((m) => m.nombre === 'Dino')?.activo === false, 'El administrador desactiva a un trabajador');
    const sinCambio = await capturarError(() => trabajador.cambiarMiembro(info.negocioId, miembros.find((m) => m.nombre === 'Ana')!.usuarioId, { rol: 'estandar' }));
    afirmar(sinCambio?.codigo === 'sin_cambios', 'Un trabajador NO puede cambiar a nadie (0 filas → error claro)');

    const desactivado = await trabajador.miNegocio();
    afirmar(desactivado === null, 'Un trabajador desactivado ya no tiene negocio');

    // Crear negocio con cuenta que ya existía (intento anterior cortado): entra con la misma clave
    const otraVez = new ServicioCuentaNegocio(new ClienteNube(CONFIG, crearAlmacen(), llamar));
    const mal = await capturarError(() => otraVez.crearNegocioNuevo({ correo: 'dueno@gmail.com', clave: 'clave-equivocada', nombreNegocio: 'X', miNombre: 'Y' }));
    afirmar(mal?.codigo === 'invalid_credentials' && !otraVez.haySesion(), 'Si la cuenta ya existe y la clave no es la misma, no entra');
  }

  console.log('\n🎉 Cliente de la nube y cuenta del negocio: todo bien.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
