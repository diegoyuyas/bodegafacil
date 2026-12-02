/**
 * Vende Fácil — Migración 0047: fiados listos para sincronizar (Etapa 4b).
 * ------------------------------------------------------------
 *  - pago_deuda, deuda_cliente y bitacora_anulacion_pago: triggers que anotan en `cola_cambios` (mismas reglas de
 *    la 0046). pago_deuda lleva además `dispositivo_id` (qué celular cobró). Una deuda NO se anota al cambiar
 *    (su saldo se mueve con cada pago): en la nube una deuda nunca cambia.
 *  - cliente: ahora también cuentan como «dato de catálogo» fecha_compromiso y ultimo_recordatorio_en, para que la
 *    cobranza (promesas de pago y recordatorios por WhatsApp) se vea igual en todos los celulares.
 *
 * Solo agrega. En modo Local no anota nada. Sin dependencias de la app, para poder probar su SQL aparte.
 */
import { MODO_NUBE, NO_APLICANDO } from './migracion-0045';
import { prepararTablaParaSincronizar, triggersDeSincronizacion } from './migracion-0046';

export interface TablaFiados {
  tabla: string;
  conDispositivo: boolean;
  /** Anotar en la cola cuando la fila CAMBIA (no solo cuando se crea). */
  anotarCambios: boolean;
}

export const TABLAS_FIADOS_LOCAL: ReadonlyArray<TablaFiados> = [
  { tabla: 'deuda_cliente', conDispositivo: false, anotarCambios: false },
  { tabla: 'pago_deuda', conDispositivo: true, anotarCambios: true },
  { tabla: 'bitacora_anulacion_pago', conDispositivo: false, anotarCambios: true },
];

/** Datos de cliente que cuentan para «gana el último» (los de la 0045 más la cobranza). */
export const COLUMNAS_CATALOGO_CLIENTE = ['nombre', 'documento', 'telefono', 'direccion', 'activo', 'fecha_compromiso', 'ultimo_recordatorio_en'];

export function sentenciasMigracion0047(): string[] {
  const s: string[] = [];
  for (const { tabla, conDispositivo, anotarCambios } of TABLAS_FIADOS_LOCAL) {
    s.push(...prepararTablaParaSincronizar(tabla, conDispositivo));
    s.push(...triggersDeSincronizacion(tabla, conDispositivo, anotarCambios));
  }
  s.push('DROP TRIGGER IF EXISTS trg_cliente_catalogo_au;');
  s.push(
    `CREATE TRIGGER trg_cliente_catalogo_au AFTER UPDATE OF ${COLUMNAS_CATALOGO_CLIENTE.join(', ')} ON cliente
       WHEN ${NO_APLICANDO} AND NEW.catalogo_en IS OLD.catalogo_en
       BEGIN
         UPDATE cliente SET catalogo_en = datetime('now') WHERE rowid = NEW.rowid;
         INSERT INTO cola_cambios (tabla, registro_uuid, operacion)
           SELECT 'cliente', uuid, 'actualizar' FROM cliente WHERE rowid = NEW.rowid AND ${MODO_NUBE};
       END;`,
  );
  return s;
}
