/**
 * Vende Fácil — Modo de datos (ajuste interno)
 * ------------------------------------------------------------
 * 'local': los datos viven solo en este celular, sin cuenta ni conexión (como siempre).
 * 'nube':  el celular tiene cuenta del negocio en la nube (Más → Cuenta del negocio) para usar varios celulares.
 *
 * Etapa 2b: en modo Nube ya existe la cuenta del negocio (crear negocio, invitar trabajadores), pero los
 * productos, ventas y demás datos TODAVÍA no se sincronizan (Etapas 3 y 4). Se activa solo desde el panel
 * oculto de administrador.
 */
import type { ConfiguracionRepositorio } from './repositorios';

export type ModoDatos = 'local' | 'nube';

export const CLAVE_MODO_DATOS = 'modo_datos';
export const MODO_DATOS_PREDETERMINADO: ModoDatos = 'local';

/** Se puede elegir el modo Nube (desde la Etapa 2b: cuenta del negocio). */
export const MODO_NUBE_DISPONIBLE = true;

/** Lo guardado → modo. Cualquier cosa rara o vacía se toma como 'local'. */
export function interpretarModoDatos(valor: string | null | undefined): ModoDatos {
  return valor === 'nube' ? 'nube' : MODO_DATOS_PREDETERMINADO;
}

/** Modo con el que la app trabaja de verdad ahora mismo. */
export function leerModoDatos(configuracion: ConfiguracionRepositorio): ModoDatos {
  const guardado = interpretarModoDatos(configuracion.obtenerValor(CLAVE_MODO_DATOS));
  return guardado === 'nube' && !MODO_NUBE_DISPONIBLE ? 'local' : guardado;
}

export function guardarModoDatos(configuracion: ConfiguracionRepositorio, modo: ModoDatos): void {
  if (modo === 'nube' && !MODO_NUBE_DISPONIBLE) {
    throw new Error('El modo Nube todavía no está disponible.');
  }
  configuracion.establecerValor(CLAVE_MODO_DATOS, modo);
}
