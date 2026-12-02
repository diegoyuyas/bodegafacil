/**
 * Vende Fácil — Cuenta del negocio en la nube (reglas puras)
 * ------------------------------------------------------------
 * Todo lo que no necesita internet ni pantalla: cómo se arma el correo interno de los trabajadores,
 * validaciones de formularios, códigos de invitación, vigencia de «multi-celular» y traducción de los
 * errores del servidor a mensajes claros en español.
 *
 * Dos formas de ingresar:
 *  - Con CORREO (el dueño, normalmente): se usa tal cual.
 *  - Con USUARIO (trabajadores, sin correo): la app arma un correo interno `usuario.CODIGONEGOCIO@dominio`.
 *    Ese correo nunca se muestra y jamás recibe mensajes (el servidor no pide confirmar correos).
 */

/** Dominio de los correos internos de trabajadores. Nunca se envía nada a estas direcciones. */
export const DOMINIO_CORREO_INTERNO = 'vendefacil.app';

export const LARGO_CODIGO_NEGOCIO = 6;
export const LARGO_CODIGO_INVITACION = 12;
export const MINIMO_CARACTERES_USUARIO = 3;
export const MAXIMO_CARACTERES_USUARIO = 30;
export const MINIMO_CARACTERES_CLAVE_NUBE = 8;
export const MAXIMO_CARACTERES_NOMBRE_NEGOCIO = 80;
export const MAXIMO_CARACTERES_NOMBRE_PERSONA = 60;

export type RolNegocio = 'administrador' | 'estandar';

export const ETIQUETA_ROL: Record<RolNegocio, string> = {
  administrador: 'Administrador',
  estandar: 'Trabajador',
};

export interface InfoNegocio {
  negocioId: string;
  nombreNegocio: string;
  codigoNegocio: string;
  /** ISO 8601 o null si nunca se activó «multi-celular». */
  multiCelularHasta: string | null;
  miRol: RolNegocio;
  miNombre: string;
}

export interface MiembroNegocio {
  usuarioId: string;
  nombre: string;
  rol: RolNegocio;
  activo: boolean;
}

// ---------------------------------------------------------------------------------------------
// Usuario, correo y códigos
// ---------------------------------------------------------------------------------------------

/** Minúsculas, sin tildes, solo letras, números, punto, guion y guion bajo. */
export function normalizarUsuario(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, MAXIMO_CARACTERES_USUARIO);
}

export function esCorreo(texto: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(texto.trim());
}

/** Mayúsculas y solo letras/números (el código de negocio que se escribe a mano). */
export function normalizarCodigoNegocio(texto: string): string {
  return texto.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, LARGO_CODIGO_NEGOCIO);
}

export function normalizarCodigoInvitacion(texto: string): string {
  return texto.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, LARGO_CODIGO_INVITACION);
}

/** 'a1b2c3d4e5f6' → 'A1B2-C3D4-E5F6' (parcial mientras se escribe). */
export function formatearCodigoInvitacion(texto: string): string {
  const limpio = normalizarCodigoInvitacion(texto);
  return [limpio.slice(0, 4), limpio.slice(4, 8), limpio.slice(8, 12)].filter(Boolean).join('-');
}

export function armarCorreoInterno(usuario: string, codigoNegocio: string): string {
  return `${normalizarUsuario(usuario)}.${normalizarCodigoNegocio(codigoNegocio).toLowerCase()}@${DOMINIO_CORREO_INTERNO}`;
}

export type ResolucionCorreo = { ok: true; correo: string; esInterno: boolean } | { ok: false; error: string };

/**
 * Convierte lo que escribió la persona («juan@gmail.com» o «dino») en el correo con el que se
 * registra/ingresa. Con usuario hace falta el código del negocio.
 */
export function resolverCorreo(identificador: string, codigoNegocio: string): ResolucionCorreo {
  const texto = identificador.trim();
  if (!texto) return { ok: false, error: 'Escribe tu usuario o correo.' };
  if (texto.includes('@')) {
    if (!esCorreo(texto)) return { ok: false, error: 'Ese correo no parece válido.' };
    return { ok: true, correo: texto.toLowerCase(), esInterno: false };
  }
  const usuario = normalizarUsuario(texto);
  if (usuario.length < MINIMO_CARACTERES_USUARIO) {
    return { ok: false, error: `El usuario necesita al menos ${MINIMO_CARACTERES_USUARIO} letras o números.` };
  }
  if (normalizarCodigoNegocio(codigoNegocio).length !== LARGO_CODIGO_NEGOCIO) {
    return { ok: false, error: `Escribe el código del negocio (${LARGO_CODIGO_NEGOCIO} caracteres).` };
  }
  return { ok: true, correo: armarCorreoInterno(usuario, codigoNegocio), esInterno: true };
}

/** El correo interno de un trabajador nunca se muestra: se reemplaza por un texto claro. */
export function correoParaMostrar(correo: string): string {
  return correo.toLowerCase().endsWith(`@${DOMINIO_CORREO_INTERNO}`) ? 'usuario de trabajador' : correo;
}

export function validarClaveNube(clave: string): string | null {
  if (clave.length < MINIMO_CARACTERES_CLAVE_NUBE) {
    return `La contraseña necesita al menos ${MINIMO_CARACTERES_CLAVE_NUBE} caracteres.`;
  }
  return null;
}

export function validarNombre(texto: string, etiqueta: string, maximo: number): string | null {
  const limpio = texto.trim();
  if (!limpio) return `Escribe ${etiqueta}.`;
  if (limpio.length > maximo) return `${etiqueta[0]?.toUpperCase() ?? ''}${etiqueta.slice(1)} es muy largo (máximo ${maximo} letras).`;
  return null;
}

// ---------------------------------------------------------------------------------------------
// Vigencia de «multi-celular»
// ---------------------------------------------------------------------------------------------

export interface VigenciaMulticelular {
  vigente: boolean;
  diasRestantes: number | null;
  texto: string;
}

const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

function fechaCorta(fecha: Date): string {
  return `${fecha.getDate()} ${MESES[fecha.getMonth()]} ${fecha.getFullYear()}`;
}

export function describirVigencia(hastaIso: string | null, ahora: Date): VigenciaMulticelular {
  if (!hastaIso) {
    return { vigente: false, diasRestantes: null, texto: 'Multi-celular no está activado para este negocio. Pídelo a Vende Fácil.' };
  }
  const hasta = new Date(hastaIso);
  if (Number.isNaN(hasta.getTime())) {
    return { vigente: false, diasRestantes: null, texto: 'No se pudo leer la fecha de multi-celular.' };
  }
  const milisegundos = hasta.getTime() - ahora.getTime();
  if (milisegundos <= 0) {
    return { vigente: false, diasRestantes: 0, texto: `Multi-celular venció el ${fechaCorta(hasta)}. Pide la renovación a Vende Fácil.` };
  }
  const dias = Math.ceil(milisegundos / 86_400_000);
  return {
    vigente: true,
    diasRestantes: dias,
    texto: `Multi-celular activo hasta el ${fechaCorta(hasta)} (${dias === 1 ? 'queda 1 día' : `quedan ${dias} días`}).`,
  };
}

// ---------------------------------------------------------------------------------------------
// Mensaje para invitar por WhatsApp
// ---------------------------------------------------------------------------------------------

export function mensajeInvitacion(params: {
  nombreNegocio: string;
  codigoNegocio: string;
  codigoInvitacion: string;
  dias: number;
}): string {
  return (
    `Te invito a trabajar en «${params.nombreNegocio}» con Vende Fácil.\n\n` +
    `Abre la app → Más → Cuenta del negocio → «Unirme con código» y escribe:\n` +
    `• Código del negocio: ${params.codigoNegocio}\n` +
    `• Código de invitación: ${params.codigoInvitacion}\n` +
    `• Elige tu usuario y una contraseña.\n\n` +
    `El código de invitación sirve una sola vez y vence en ${params.dias} ${params.dias === 1 ? 'día' : 'días'}.`
  );
}

// ---------------------------------------------------------------------------------------------
// Errores del servidor → mensajes claros
// ---------------------------------------------------------------------------------------------

/** Forma mínima de un error de la nube (la cumple `ErrorNube`, que es un `Error` con `codigo`). */
export interface ErrorNubeBasico {
  codigo: string;
  message: string;
}

const MENSAJES_POR_CODIGO: Record<string, string> = {
  sin_conexion: 'No hay conexión con la nube. Revisa tu internet e inténtalo de nuevo.',
  sin_sesion: 'Primero ingresa a tu cuenta.',
  sesion_vencida: 'Tu sesión venció. Ingresa de nuevo.',
  invalid_credentials: 'Usuario o contraseña incorrectos.',
  user_already_exists: 'Ese usuario o correo ya está registrado. Usa «Ingresar».',
  email_exists: 'Ese usuario o correo ya está registrado. Usa «Ingresar».',
  weak_password: 'La contraseña es muy débil. Usa una más larga o más difícil de adivinar.',
  over_request_rate_limit: 'Demasiados intentos seguidos. Espera unos minutos e inténtalo de nuevo.',
  over_email_send_rate_limit: 'Demasiados intentos seguidos. Espera unos minutos e inténtalo de nuevo.',
  email_address_invalid: 'El servidor no aceptó ese correo. Prueba con otro correo.',
  signup_disabled: 'El registro de cuentas está desactivado en el servidor.',
  confirmacion_pendiente: 'El servidor está pidiendo confirmar el correo. Avisa a Vende Fácil para que lo desactive.',
  codigo_invalido: 'El código de invitación no es válido, ya se usó o venció. Pide uno nuevo al administrador.',
  bloqueado: 'Demasiados códigos incorrectos. Espera 1 hora e inténtalo de nuevo.',
  '42501': 'No tienes permiso para hacer esto.',
  PGRST301: 'Tu sesión venció. Ingresa de nuevo.',
  PGRST303: 'Tu sesión venció. Ingresa de nuevo.',
};

export function traducirErrorNube(error: ErrorNubeBasico): string {
  const conocido = MENSAJES_POR_CODIGO[error.codigo];
  if (conocido) return conocido;
  // Los mensajes que escribimos nosotros en el servidor (raise exception) ya vienen en español.
  if (error.codigo === 'P0001' && error.message) return error.message;
  return error.message ? `No se pudo completar: ${error.message}` : 'No se pudo completar. Inténtalo de nuevo.';
}
