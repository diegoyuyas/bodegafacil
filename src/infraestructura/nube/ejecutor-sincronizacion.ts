/**
 * Vende Fácil — Ejecutor de la sincronización (lo que llaman el segundo plano y la pantalla)
 * ------------------------------------------------------------
 * Decide si toca sincronizar (modo Nube + sesión + negocio activo), corre el motor, guarda la base
 * y deja el estado listo para el indicador. Nunca lanza errores: los convierte en estado.
 * Una sola sincronización a la vez.
 */
import { describirVigencia, traducirErrorNube } from '../../core/cuenta-negocio';
import { leerModoDatos } from '../../core/modo-datos';
import { type ResumenSincronizacion } from '../../core/sincronizacion-catalogo';
import type { ContenedorRepositorios } from '../sqlite/contenedor';
import { ErrorNube } from './cliente-nube';
import { obtenerClienteNube } from './config-nube';
import { fijarEstadoSincronizacion } from './estado-sincronizacion';
import { reservarSeriesLocales } from './reserva-series';
import { ServicioCuentaNegocio } from './servicio-cuenta-negocio';
import { CLAVE_SYNC_ULTIMA_OK, SincronizadorCatalogo, contarPendientes } from './sincronizador-catalogo';

let enCurso: Promise<void> | null = null;

export async function sincronizarAhora(contenedor: ContenedorRepositorios, opciones: { subirTodo?: boolean } = {}): Promise<void> {
  // Una sincronización normal se junta con la que ya corre. «Subir todo» espera su turno y luego corre completa.
  if (enCurso && !opciones.subirTodo) return enCurso;
  while (enCurso) await enCurso;
  enCurso = ejecutar(contenedor, opciones).finally(() => {
    enCurso = null;
  });
  return enCurso;
}

function leerUltimaOk(contenedor: ContenedorRepositorios): string | null {
  return contenedor.bd.consultar<{ valor: string }>('SELECT valor FROM configuracion_app WHERE clave = ?', [CLAVE_SYNC_ULTIMA_OK])[0]?.valor ?? null;
}

async function ejecutar(contenedor: ContenedorRepositorios, opciones: { subirTodo?: boolean }): Promise<void> {
  const nube = obtenerClienteNube();
  const servicio = new ServicioCuentaNegocio(nube);
  if (leerModoDatos(contenedor.configuracion) !== 'nube' || !servicio.haySesion()) {
    fijarEstadoSincronizacion({ fase: 'inactiva', pendientes: 0, mensaje: null, avisos: [] });
    return;
  }

  fijarEstadoSincronizacion({ fase: 'sincronizando', mensaje: null });
  try {
    const info = await servicio.miNegocio();
    if (!info) {
      fijarEstadoSincronizacion({ fase: 'sin-negocio', pendientes: contarPendientes(contenedor.bd), mensaje: null });
      return;
    }
    const vigencia = describirVigencia(info.multiCelularHasta, new Date());
    // El id de este celular se crea la primera vez que se pide; las ventas y movimientos lo llevan anotado.
    const dispositivoId = contenedor.plan.obtenerIdDispositivoTexto();
    // Cada serie de comprobantes se reserva para ESTE celular antes de emitir con ella. Un fallo aquí no frena el resto.
    let avisosSeries: string[] = [];
    try {
      avisosSeries = await reservarSeriesLocales(contenedor.bd, nube, info.negocioId, dispositivoId);
    } catch (error) {
      if (error instanceof ErrorNube && error.codigo === 'sin_conexion') throw error;
      avisosSeries = ['No se pudieron reservar las series de comprobantes. Se reintentará.'];
    }
    const sincronizador = new SincronizadorCatalogo(contenedor.bd, nube, info.negocioId, { puedeSubir: vigencia.vigente, dispositivoId });
    const resumen: ResumenSincronizacion = opciones.subirTodo ? await sincronizador.subirTodo() : await sincronizador.sincronizar();
    // Se guarda siempre que la base cambió: filas bajadas, cola marcada como enviada o cursores nuevos.
    await contenedor.persistir();

    const avisos = [...avisosSeries, ...resumen.avisos];
    let mensaje: string | null = null;
    if (!vigencia.vigente) {
      mensaje = `${vigencia.texto} Solo se descargan datos; los cambios de este celular esperan.`;
    } else if (avisos.length > 0) {
      mensaje = `Se sincronizó, pero hay ${avisos.length} aviso${avisos.length === 1 ? '' : 's'} para revisar.`;
    }
    fijarEstadoSincronizacion({
      fase: !vigencia.vigente || avisos.length > 0 ? 'con-avisos' : 'al-dia',
      pendientes: sincronizador.pendientes(),
      ultimaOk: leerUltimaOk(contenedor),
      mensaje,
      avisos,
    });
  } catch (error) {
    const mensaje = error instanceof ErrorNube ? traducirErrorNube(error) : 'No se pudo sincronizar. Se reintentará solo.';
    fijarEstadoSincronizacion({
      fase: error instanceof ErrorNube && error.codigo === 'sin_conexion' ? 'inactiva' : 'error',
      pendientes: contarPendientes(contenedor.bd),
      mensaje,
    });
  }
}
