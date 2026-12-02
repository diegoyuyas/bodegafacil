/**
 * Vende Fácil — Estado de la sincronización (en memoria, compartido entre pantallas)
 * ------------------------------------------------------------
 * Lo escribe el ejecutor de segundo plano y lo leen las pantallas que muestran el indicador.
 */
import type { FaseSincronizacion } from '../../core/sincronizacion-catalogo';

export interface EstadoSincronizacion {
  fase: FaseSincronizacion;
  pendientes: number;
  /** 'YYYY-MM-DD HH:MM:SS' en UTC, o null si nunca. */
  ultimaOk: string | null;
  mensaje: string | null;
  avisos: string[];
}

let estado: EstadoSincronizacion = { fase: 'inactiva', pendientes: 0, ultimaOk: null, mensaje: null, avisos: [] };
const oyentes = new Set<() => void>();

export function obtenerEstadoSincronizacion(): EstadoSincronizacion {
  return estado;
}

export function fijarEstadoSincronizacion(parcial: Partial<EstadoSincronizacion>): void {
  estado = { ...estado, ...parcial };
  for (const oyente of oyentes) oyente();
}

/** Devuelve la función para dejar de escuchar. */
export function suscribirEstadoSincronizacion(oyente: () => void): () => void {
  oyentes.add(oyente);
  return () => {
    oyentes.delete(oyente);
  };
}
