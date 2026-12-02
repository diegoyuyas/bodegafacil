/**
 * Vende Fácil — Reserva de series de comprobantes (Etapa 4a)
 * ------------------------------------------------------------
 * Reserva en la nube cada serie activa de este celular (una sola vez por serie). Si otra persona ya la
 * reservó para otro celular, queda marcada como «en conflicto» y este celular no podrá emitir con ella
 * hasta que la cambie. Ver `core/series-nube.ts`.
 */
import { claveConflictoSerie, claveReservaSerie, mensajeSerieOcupada } from '../../core/series-nube';
import type { BdSincronizable } from './sincronizador-catalogo';

export interface NubeRpc {
  rpc<T>(nombre: string, argumentos: Record<string, unknown>): Promise<T>;
}

function leer(bd: BdSincronizable, clave: string): string | null {
  return bd.consultar<{ valor: string }>('SELECT valor FROM configuracion_app WHERE clave = ?', [clave])[0]?.valor ?? null;
}

function escribir(bd: BdSincronizable, clave: string, valor: string): void {
  bd.ejecutar('INSERT INTO configuracion_app (clave, valor) VALUES (?, ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor', [clave, valor]);
}

/** Devuelve los avisos (series que otro celular ya usa). Si la nube falla, el error sube para reintentar luego. */
export async function reservarSeriesLocales(bd: BdSincronizable, nube: NubeRpc, negocioId: string, dispositivoId: string): Promise<string[]> {
  const avisos: string[] = [];
  const series = bd.consultar<{ tipo: string; serie: string }>('SELECT tipo, serie FROM serie_comprobante WHERE activo = 1');
  for (const { tipo, serie } of series) {
    if (leer(bd, claveReservaSerie(tipo, serie)) === '1') continue;
    if (leer(bd, claveConflictoSerie(tipo, serie)) === '1') {
      avisos.push(mensajeSerieOcupada(serie));
      continue;
    }
    const respuesta = await nube.rpc<{ ok: boolean; motivo?: string }>('reclamar_serie', {
      p_negocio: negocioId,
      p_tipo: tipo,
      p_serie: serie,
      p_dispositivo: dispositivoId,
    });
    if (respuesta.ok) {
      escribir(bd, claveReservaSerie(tipo, serie), '1');
    } else {
      escribir(bd, claveConflictoSerie(tipo, serie), '1');
      avisos.push(mensajeSerieOcupada(serie));
    }
  }
  return avisos;
}
