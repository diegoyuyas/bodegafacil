/**
 * Vende Fácil — Cliente mínimo de la nube (Supabase), sin librerías externas
 * ------------------------------------------------------------
 * Habla con tres partes de Supabase usando `fetch`:
 *   /auth/v1/...  → crear cuenta, ingresar, renovar sesión, salir
 *   /rest/v1/rpc  → las funciones del servidor (crear negocio, invitar, unirse)
 *   /rest/v1/tabla → leer y actualizar filas (siempre bajo las reglas RLS del servidor)
 *
 * Solo lleva la clave PÚBLICA (publishable). La seguridad no depende de esconderla, sino de las reglas
 * RLS del servidor. La clave `service_role` / `secret` JAMÁS va en la app.
 *
 * La sesión (tokens) se guarda en un `AlmacenSesion`; en el celular es `localStorage`, a propósito
 * fuera de la base SQLite para que no viaje en los respaldos.
 */

export interface ConfigNube {
  /** Ej.: https://xxxx.supabase.co (sin barra final). */
  url: string;
  /** Clave pública (sb_publishable_… o anon). */
  claveAnon: string;
}

export interface SesionNube {
  accessToken: string;
  refreshToken: string;
  /** Segundos desde 1970 en que vence el accessToken. */
  expiraEn: number;
  usuarioId: string;
  correo: string;
}

export interface AlmacenSesion {
  leer(): SesionNube | null;
  guardar(sesion: SesionNube): void;
  borrar(): void;
}

export class ErrorNube extends Error {
  constructor(
    readonly codigo: string,
    mensaje: string,
    readonly estado?: number,
  ) {
    super(mensaje);
    this.name = 'ErrorNube';
  }
}

type FuncionFetch = (entrada: string, init?: RequestInit) => Promise<Response>;

/** Se renueva el token si le quedan menos de estos segundos. */
const MARGEN_RENOVAR_SEGUNDOS = 60;

interface RespuestaSesion {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  expires_at?: number;
  user?: { id?: string; email?: string };
}

export class ClienteNube {
  private renovando: Promise<SesionNube> | null = null;

  constructor(
    private readonly config: ConfigNube,
    private readonly almacen: AlmacenSesion,
    private readonly llamar: FuncionFetch = (entrada, init) => fetch(entrada, init),
    private readonly ahora: () => number = () => Date.now(),
  ) {}

  // ---------------------------------------------------------------------------------------
  // Sesión
  // ---------------------------------------------------------------------------------------

  sesionActual(): SesionNube | null {
    return this.almacen.leer();
  }

  /** Crea la cuenta. Con la confirmación de correo desactivada en Supabase, ya deja la sesión abierta. */
  async registrar(correo: string, clave: string): Promise<SesionNube> {
    const respuesta = await this.pedir('/auth/v1/signup', { metodo: 'POST', cuerpo: { email: correo, password: clave } });
    const datos = (await respuesta.json()) as RespuestaSesion;
    if (!datos.access_token) throw new ErrorNube('confirmacion_pendiente', 'El servidor pide confirmar el correo.');
    return this.guardarSesion(datos);
  }

  async ingresar(correo: string, clave: string): Promise<SesionNube> {
    const respuesta = await this.pedir('/auth/v1/token?grant_type=password', {
      metodo: 'POST',
      cuerpo: { email: correo, password: clave },
    });
    return this.guardarSesion((await respuesta.json()) as RespuestaSesion);
  }

  async cerrarSesion(): Promise<void> {
    const sesion = this.almacen.leer();
    this.almacen.borrar();
    if (!sesion) return;
    try {
      await this.pedir('/auth/v1/logout', { metodo: 'POST', token: sesion.accessToken });
    } catch {
      // Sin internet o token vencido: la sesión local ya se borró, que es lo que importa.
    }
  }

  // ---------------------------------------------------------------------------------------
  // Datos (siempre con la sesión de la persona)
  // ---------------------------------------------------------------------------------------

  async rpc<T>(nombre: string, argumentos: Record<string, unknown>): Promise<T> {
    const respuesta = await this.pedirAutenticado(`/rest/v1/rpc/${encodeURIComponent(nombre)}`, {
      metodo: 'POST',
      cuerpo: argumentos,
    });
    return (await respuesta.json()) as T;
  }

  /** `consulta` es el texto de filtros de PostgREST, ej. `select=id,nombre&activo=eq.true`. */
  async seleccionar<T>(tabla: string, consulta: string): Promise<T[]> {
    const respuesta = await this.pedirAutenticado(`/rest/v1/${encodeURIComponent(tabla)}?${consulta}`, { metodo: 'GET' });
    return (await respuesta.json()) as T[];
  }

  /**
   * Inserta o actualiza varias filas de una vez (si la fila ya existe, la actualiza). Las reglas del servidor
   * deciden qué se acepta: por ejemplo, una versión más vieja que la guardada se ignora sin error.
   */
  async insertarOActualizar(
    tabla: string,
    filas: Record<string, unknown>[],
    columnasUnicas: string,
    opciones: { ignorarDuplicados?: boolean } = {},
  ): Promise<void> {
    if (filas.length === 0) return;
    // `ignore-duplicates`: para filas que nunca cambian (kardex, líneas de venta): si ya existe, no se toca.
    const resolucion = opciones.ignorarDuplicados ? 'ignore-duplicates' : 'merge-duplicates';
    await this.pedirAutenticado(`/rest/v1/${encodeURIComponent(tabla)}?on_conflict=${encodeURIComponent(columnasUnicas)}`, {
      metodo: 'POST',
      cuerpo: filas,
      cabeceras: { Prefer: `resolution=${resolucion},return=minimal` },
    });
  }

  /** Devuelve cuántas filas cambiaron (0 = las reglas del servidor no lo permitieron o no existe). */
  async actualizar(tabla: string, filtros: string, cambios: Record<string, unknown>): Promise<number> {
    const respuesta = await this.pedirAutenticado(`/rest/v1/${encodeURIComponent(tabla)}?${filtros}`, {
      metodo: 'PATCH',
      cuerpo: cambios,
      cabeceras: { Prefer: 'return=representation' },
    });
    const filas = (await respuesta.json()) as unknown[];
    return Array.isArray(filas) ? filas.length : 0;
  }

  // ---------------------------------------------------------------------------------------
  // Internos
  // ---------------------------------------------------------------------------------------

  private guardarSesion(datos: RespuestaSesion): SesionNube {
    if (!datos.access_token || !datos.refresh_token || !datos.user?.id) {
      throw new ErrorNube('respuesta_invalida', 'El servidor devolvió una respuesta que no se entiende.');
    }
    const ahoraSegundos = Math.floor(this.ahora() / 1000);
    const sesion: SesionNube = {
      accessToken: datos.access_token,
      refreshToken: datos.refresh_token,
      expiraEn: datos.expires_at ?? ahoraSegundos + (datos.expires_in ?? 3600),
      usuarioId: datos.user.id,
      correo: datos.user.email ?? '',
    };
    this.almacen.guardar(sesion);
    return sesion;
  }

  private async tokenValido(forzarRenovar = false): Promise<string> {
    const sesion = this.almacen.leer();
    if (!sesion) throw new ErrorNube('sin_sesion', 'No hay sesión iniciada.');
    const ahoraSegundos = Math.floor(this.ahora() / 1000);
    if (!forzarRenovar && sesion.expiraEn - ahoraSegundos > MARGEN_RENOVAR_SEGUNDOS) return sesion.accessToken;
    // Una sola renovación a la vez: el servidor rota el refresh token y uno viejo ya no sirve.
    if (!this.renovando) {
      this.renovando = this.renovar(sesion).finally(() => {
        this.renovando = null;
      });
    }
    return (await this.renovando).accessToken;
  }

  private async renovar(sesion: SesionNube): Promise<SesionNube> {
    try {
      const respuesta = await this.pedir('/auth/v1/token?grant_type=refresh_token', {
        metodo: 'POST',
        cuerpo: { refresh_token: sesion.refreshToken },
      });
      return this.guardarSesion((await respuesta.json()) as RespuestaSesion);
    } catch (error) {
      // Si el servidor rechazó el refresh token, la sesión ya no sirve. Si solo falló la red, se conserva.
      if (error instanceof ErrorNube && error.codigo !== 'sin_conexion' && (error.estado ?? 0) >= 400 && (error.estado ?? 0) < 500) {
        this.almacen.borrar();
        throw new ErrorNube('sesion_vencida', 'La sesión venció.', error.estado);
      }
      throw error;
    }
  }

  private async pedirAutenticado(
    ruta: string,
    opciones: { metodo: string; cuerpo?: unknown; cabeceras?: Record<string, string> },
  ): Promise<Response> {
    try {
      return await this.pedir(ruta, { ...opciones, token: await this.tokenValido() });
    } catch (error) {
      // Reloj del celular desfasado: el servidor dice "vencido" aunque nosotros lo creíamos vigente. Una sola vez.
      if (error instanceof ErrorNube && (error.estado === 401 || error.codigo === 'PGRST301')) {
        return this.pedir(ruta, { ...opciones, token: await this.tokenValido(true) });
      }
      throw error;
    }
  }

  private async pedir(
    ruta: string,
    opciones: { metodo: string; cuerpo?: unknown; token?: string; cabeceras?: Record<string, string> },
  ): Promise<Response> {
    const cabeceras: Record<string, string> = {
      apikey: this.config.claveAnon,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...opciones.cabeceras,
    };
    // Las claves sb_publishable_ no son JWT: solo se mandan como `apikey`. El Bearer es el token de la persona.
    if (opciones.token) cabeceras.Authorization = `Bearer ${opciones.token}`;

    let respuesta: Response;
    try {
      respuesta = await this.llamar(`${this.config.url}${ruta}`, {
        method: opciones.metodo,
        headers: cabeceras,
        body: opciones.cuerpo === undefined ? undefined : JSON.stringify(opciones.cuerpo),
      });
    } catch {
      throw new ErrorNube('sin_conexion', 'No hay conexión con la nube.');
    }
    if (!respuesta.ok) throw await leerError(respuesta);
    return respuesta;
  }
}

async function leerError(respuesta: Response): Promise<ErrorNube> {
  let cuerpo: Record<string, unknown> = {};
  try {
    cuerpo = (await respuesta.json()) as Record<string, unknown>;
  } catch {
    // Sin cuerpo JSON: se usa solo el estado HTTP.
  }
  const texto = (valor: unknown): string => (typeof valor === 'string' ? valor : '');
  // Auth manda `error_code` (texto) y un `code` numérico; PostgREST manda `code` (ej. P0001, 42501, PGRST301).
  const codigo = texto(cuerpo.error_code) || (typeof cuerpo.code === 'string' ? cuerpo.code : '') || String(respuesta.status);
  const mensaje = texto(cuerpo.msg) || texto(cuerpo.message) || texto(cuerpo.error_description) || texto(cuerpo.error);
  return new ErrorNube(codigo, mensaje, respuesta.status);
}
