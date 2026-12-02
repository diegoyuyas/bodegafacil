/**
 * Vende Fácil — Series de comprobantes en modo Nube (Etapa 4a)
 * ------------------------------------------------------------
 * Una serie (ej. B001) pertenece a UN solo celular del negocio. Si dos celulares emitieran «B001-5», el
 * comprobante saldría repetido. La serie se reserva en la nube (con internet) y se anota en este celular;
 * mientras esté en modo Nube, un celular NO emite con una serie que no tenga reservada.
 */
import type { ConfiguracionRepositorio } from './repositorios';
import { leerModoDatos } from './modo-datos';

export const PREFIJO_SERIE_RESERVADA = 'serie_reservada:';
export const PREFIJO_SERIE_CONFLICTO = 'serie_conflicto:';

const normalizar = (tipo: string, serie: string): string => `${tipo}:${serie.trim().toUpperCase()}`;

export const claveReservaSerie = (tipo: string, serie: string): string => `${PREFIJO_SERIE_RESERVADA}${normalizar(tipo, serie)}`;
export const claveConflictoSerie = (tipo: string, serie: string): string => `${PREFIJO_SERIE_CONFLICTO}${normalizar(tipo, serie)}`;

export function mensajeSerieNoReservada(serie: string): string {
  return `La serie ${serie} todavía no está reservada para este celular. Conéctate a internet y entra a Más → Cuenta del negocio → «Sincronizar ahora»; después vuelve a emitir.`;
}

export function mensajeSerieOcupada(serie: string): string {
  return `La serie ${serie} ya la usa otro celular del negocio. Cámbiala por otra en Más → Configuración → Configuración de Series, o no podrás emitir comprobantes con ella.`;
}

/**
 * Texto de error si este celular NO puede emitir con la serie, o null si puede.
 * En modo Local siempre puede (como siempre).
 */
export function errorSiSerieNoReservada(configuracion: ConfiguracionRepositorio, tipo: string, serie: string): string | null {
  if (leerModoDatos(configuracion) !== 'nube') return null;
  return configuracion.obtenerValor(claveReservaSerie(tipo, serie)) === '1' ? null : mensajeSerieNoReservada(serie);
}
