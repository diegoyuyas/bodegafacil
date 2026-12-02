/**
 * Vende Fácil — Migración 0044: base lista para sincronizar (Etapa 1 del plan multi-celular).
 * ------------------------------------------------------------
 * Solo AGREGA (no cambia ni borra nada existente):
 *  - `uuid`: identificador único de cada fila, el mismo en todos los celulares. Las filas que ya
 *    existen lo reciben aquí (UUID v4); las nuevas lo reciben solas por un trigger.
 *  - `actualizado_en`: cuándo cambió la fila por última vez (se mantiene sola por triggers).
 *    Las tablas que ya la tenían (categoria, producto, usuario, serie_comprobante) la conservan.
 *  - `eliminado_en`: borrado lógico. Todavía nada lo usa (queda en NULL); es para la sincronización.
 *  - `cola_cambios`: tabla de cambios por enviar. Todavía nada la llena (eso llega con la sincronización).
 *
 * Los IDs numéricos actuales NO se tocan. Sin este archivo no hay forma de cambiar los datos: solo
 * genera sentencias SQL; `migraciones.ts` las ejecuta dentro de UNA transacción.
 * Este archivo no importa nada a propósito, para poder probar su SQL fuera de la app.
 */

/** Tablas que se sincronizarán. `tieneActualizadoEn`: la columna ya existía en esquema.sql. */
export const TABLAS_SINCRONIZABLES: ReadonlyArray<{ tabla: string; tieneActualizadoEn: boolean }> = [
  { tabla: 'categoria', tieneActualizadoEn: true },
  { tabla: 'producto', tieneActualizadoEn: true },
  { tabla: 'producto_historial', tieneActualizadoEn: false },
  { tabla: 'cliente', tieneActualizadoEn: false },
  { tabla: 'venta', tieneActualizadoEn: false },
  { tabla: 'detalle_venta', tieneActualizadoEn: false },
  { tabla: 'deuda_cliente', tieneActualizadoEn: false },
  { tabla: 'pago_deuda', tieneActualizadoEn: false },
  { tabla: 'bitacora_anulacion_pago', tieneActualizadoEn: false },
  { tabla: 'movimiento_caja', tieneActualizadoEn: false },
  { tabla: 'proveedor', tieneActualizadoEn: false },
  { tabla: 'compra', tieneActualizadoEn: false },
  { tabla: 'detalle_compra', tieneActualizadoEn: false },
  { tabla: 'movimiento_inventario', tieneActualizadoEn: false },
  { tabla: 'usuario', tieneActualizadoEn: true },
  { tabla: 'actividad_usuario', tieneActualizadoEn: false },
  { tabla: 'serie_comprobante', tieneActualizadoEn: true },
  { tabla: 'usuario_serie', tieneActualizadoEn: false },
];

/** UUID v4 generado por SQLite (se evalúa una vez por fila). */
const UUID_V4_SQL =
  "lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || " +
  "substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))";

export function sentenciasMigracion0044(): string[] {
  const s: string[] = [];

  // 1. Columnas nuevas.
  for (const { tabla, tieneActualizadoEn } of TABLAS_SINCRONIZABLES) {
    s.push(`ALTER TABLE ${tabla} ADD COLUMN uuid TEXT;`);
    s.push(`ALTER TABLE ${tabla} ADD COLUMN eliminado_en TEXT;`);
    if (!tieneActualizadoEn) s.push(`ALTER TABLE ${tabla} ADD COLUMN actualizado_en TEXT;`);
  }

  // 2. Rellenar las filas que ya existen (antes de crear los triggers, para que no se pisen).
  for (const { tabla, tieneActualizadoEn } of TABLAS_SINCRONIZABLES) {
    s.push(`UPDATE ${tabla} SET uuid = ${UUID_V4_SQL} WHERE uuid IS NULL;`);
    if (!tieneActualizadoEn) s.push(`UPDATE ${tabla} SET actualizado_en = datetime('now') WHERE actualizado_en IS NULL;`);
  }

  // 3. Un uuid no se repite jamás.
  for (const { tabla } of TABLAS_SINCRONIZABLES) {
    s.push(`CREATE UNIQUE INDEX IF NOT EXISTS idx_${tabla}_uuid ON ${tabla}(uuid);`);
  }

  // 4. Triggers: filas nuevas reciben uuid y fecha; cualquier cambio actualiza la fecha.
  //    - Si quien inserta ya trae uuid / actualizado_en (lo hará la sincronización al bajar filas de la nube), se respetan.
  //    - Si quien actualiza ya cambió actualizado_en a propósito, se respeta (WHEN ... IS OLD...).
  //    Por defecto SQLite no dispara un trigger dentro de sí mismo, así que no hay bucle.
  for (const { tabla } of TABLAS_SINCRONIZABLES) {
    s.push(
      `CREATE TRIGGER IF NOT EXISTS trg_${tabla}_uuid_ai AFTER INSERT ON ${tabla}
       WHEN NEW.uuid IS NULL OR NEW.actualizado_en IS NULL
       BEGIN
         UPDATE ${tabla}
            SET uuid = COALESCE(NEW.uuid, ${UUID_V4_SQL}),
                actualizado_en = COALESCE(NEW.actualizado_en, datetime('now'))
          WHERE rowid = NEW.rowid;
       END;`,
    );
    s.push(
      `CREATE TRIGGER IF NOT EXISTS trg_${tabla}_actualizado_au AFTER UPDATE ON ${tabla}
       WHEN NEW.actualizado_en IS OLD.actualizado_en
       BEGIN
         UPDATE ${tabla} SET actualizado_en = datetime('now') WHERE rowid = NEW.rowid;
       END;`,
    );
  }

  // 5. Cola de cambios por enviar a la nube (vacía por ahora).
  s.push(
    `CREATE TABLE IF NOT EXISTS cola_cambios (
       id              INTEGER PRIMARY KEY AUTOINCREMENT,
       tabla           TEXT NOT NULL,
       registro_uuid   TEXT NOT NULL,
       operacion       TEXT NOT NULL CHECK (operacion IN ('insertar','actualizar','eliminar')),
       creado_en       TEXT NOT NULL DEFAULT (datetime('now')),
       enviado_en      TEXT
     );`,
  );
  s.push(`CREATE INDEX IF NOT EXISTS idx_cola_cambios_pendientes ON cola_cambios(enviado_en, id);`);

  return s;
}
