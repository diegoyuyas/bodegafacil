/**
 * Vende Fácil — Migración 0046: ventas, kardex y caja listos para sincronizar (Etapa 4a).
 * ------------------------------------------------------------
 * Para venta, detalle_venta, movimiento_inventario y movimiento_caja:
 *  - Triggers que anotan en `cola_cambios` cada fila nueva o modificada, con las mismas reglas de la 0045:
 *    solo en modo «nube» y nunca mientras se aplican datos que bajaron de la nube (`sync_aplicando`).
 *  - `dispositivo_id` (en venta, kardex y caja): qué celular hizo cada movimiento. Sale del `device_id`
 *    de este celular. Sirve para saber quién vendió y, más adelante, filtrar la caja por celular.
 * El reloj de «gana el último» de estas tablas es `actualizado_en` (no hay stock ni saldo que lo contamine:
 * esos viven en producto y cliente, y no se copian; se recalculan con los movimientos).
 *
 * Solo agrega. En modo Local no anota nada. Sin dependencias de la app, para poder probar su SQL aparte.
 */
import { MODO_NUBE, NO_APLICANDO, UUID_V4_SQL } from './migracion-0045';

export interface TablaVentas {
  tabla: string;
  /** Lleva la columna `dispositivo_id`. */
  conDispositivo: boolean;
}

export const TABLAS_VENTAS_LOCAL: ReadonlyArray<TablaVentas> = [
  { tabla: 'venta', conDispositivo: true },
  { tabla: 'detalle_venta', conDispositivo: false },
  { tabla: 'movimiento_inventario', conDispositivo: true },
  { tabla: 'movimiento_caja', conDispositivo: true },
];

/** Clave donde la app guarda el id de este celular (la misma de la activación Premium). */
export const CLAVE_ID_DISPOSITIVO = 'device_id';
const ID_DISPOSITIVO_LOCAL = `(SELECT valor FROM configuracion_app WHERE clave = '${CLAVE_ID_DISPOSITIVO}')`;

/**
 * Triggers de sincronización de una tabla (los mismos para ventas, kardex, caja, pagos…):
 *  - al cambiar una fila: refresca `actualizado_en` y, si `anotarCambios`, la anota en la cola;
 *  - al insertar: uuid, fecha, celular de origen y aviso a la cola.
 * Nada se anota en modo Local ni mientras se aplican datos que bajaron de la nube.
 */
export function triggersDeSincronizacion(tabla: string, conDispositivo: boolean, anotarCambios = true): string[] {
  const anotarActualizacion = anotarCambios
    ? `
         INSERT INTO cola_cambios (tabla, registro_uuid, operacion)
           SELECT '${tabla}', uuid, 'actualizar' FROM ${tabla} WHERE rowid = NEW.rowid AND ${MODO_NUBE};`
    : '';
  const condicionNueva = conDispositivo
    ? 'NEW.uuid IS NULL OR NEW.actualizado_en IS NULL OR NEW.dispositivo_id IS NULL'
    : 'NEW.uuid IS NULL OR NEW.actualizado_en IS NULL';
  const asignarDispositivo = conDispositivo ? `, dispositivo_id = COALESCE(NEW.dispositivo_id, ${ID_DISPOSITIVO_LOCAL})` : '';
  return [
    // Cualquier cambio refresca `actualizado_en` y se anota (si es modo Nube y no se está aplicando lo que bajó).
    `CREATE TRIGGER trg_${tabla}_actualizado_au AFTER UPDATE ON ${tabla}
       WHEN NEW.actualizado_en IS OLD.actualizado_en AND ${NO_APLICANDO}
       BEGIN
         UPDATE ${tabla} SET actualizado_en = datetime('now') WHERE rowid = NEW.rowid;${anotarActualizacion}
       END;`,
    // Fila nueva: uuid, fecha, celular de origen y aviso a la cola. Una fila que BAJA de la nube ya trae
    // su uuid (por eso `NEW.uuid IS NULL` distingue lo que se hizo en este celular y no se vuelve a subir).
    `CREATE TRIGGER trg_${tabla}_uuid_ai AFTER INSERT ON ${tabla}
       WHEN ${condicionNueva}
       BEGIN
         UPDATE ${tabla}
            SET uuid = COALESCE(NEW.uuid, ${UUID_V4_SQL}),
                actualizado_en = COALESCE(NEW.actualizado_en, datetime('now'))${asignarDispositivo}
          WHERE rowid = NEW.rowid;
         INSERT INTO cola_cambios (tabla, registro_uuid, operacion)
           SELECT '${tabla}', uuid, 'insertar' FROM ${tabla}
            WHERE rowid = NEW.rowid AND NEW.uuid IS NULL AND ${NO_APLICANDO} AND ${MODO_NUBE};
       END;`,
  ];
}

/** Quita los triggers de la 0044 y, si la tabla lleva `dispositivo_id`, lo agrega y lo rellena con este celular. */
export function prepararTablaParaSincronizar(tabla: string, conDispositivo: boolean): string[] {
  const s = [`DROP TRIGGER IF EXISTS trg_${tabla}_actualizado_au;`, `DROP TRIGGER IF EXISTS trg_${tabla}_uuid_ai;`];
  if (conDispositivo) {
    s.push(`ALTER TABLE ${tabla} ADD COLUMN dispositivo_id TEXT;`);
    s.push(`UPDATE ${tabla} SET dispositivo_id = ${ID_DISPOSITIVO_LOCAL};`);
  }
  return s;
}

export function sentenciasMigracion0046(): string[] {
  const s: string[] = [];
  for (const { tabla, conDispositivo } of TABLAS_VENTAS_LOCAL) {
    s.push(...prepararTablaParaSincronizar(tabla, conDispositivo));
    s.push(...triggersDeSincronizacion(tabla, conDispositivo));
  }
  return s;
}
