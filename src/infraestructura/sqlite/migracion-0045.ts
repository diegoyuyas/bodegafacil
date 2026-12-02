/**
 * Vende Fácil — Migración 0045: marcas de sincronización del catálogo (Etapa 3 del plan multi-celular).
 * ------------------------------------------------------------
 * Para categoria, producto, cliente y proveedor:
 *  - `catalogo_en`: el RELOJ de la sincronización. Avanza SOLO cuando cambia un dato de catálogo
 *    (nombre, precio, teléfono…), NO cuando cambian el stock o el saldo de fiados. Así una venta en un
 *    celular no «gana» sobre un cambio de precio hecho en otro. Se usa para decidir quién es más nuevo.
 *  - Triggers que anotan en `cola_cambios` qué fila cambió, para subirla a la nube. Solo anotan si el
 *    celular está en modo «nube» y no se están aplicando datos que BAJARON de la nube
 *    (`sync_aplicando` = 1), así lo bajado nunca vuelve a subir ni se arma un vaivén entre celulares.
 *
 * Solo agrega. En modo Local no anota nada: la app se comporta igual que antes.
 * Sin imports a propósito, para poder probar su SQL fuera de la app.
 */

export interface TablaCatalogo {
  tabla: string;
  /** Columnas cuyo cambio cuenta como «cambió el catálogo» (sin stock ni saldo). */
  columnasCatalogo: string[];
}

export const TABLAS_CATALOGO_LOCAL: ReadonlyArray<TablaCatalogo> = [
  { tabla: 'categoria', columnasCatalogo: ['nombre', 'activo'] },
  {
    tabla: 'producto',
    columnasCatalogo: [
      'nombre', 'categoria_id', 'codigo', 'precio_venta', 'costo', 'stock_minimo', 'controla_stock', 'tipo',
      'unidad_medida', 'forma_venta', 'unidad_entera', 'unidad_fraccion', 'factor_fraccion', 'precio_fraccion',
      'alias', 'activo',
    ],
  },
  { tabla: 'cliente', columnasCatalogo: ['nombre', 'documento', 'telefono', 'direccion', 'activo'] },
  { tabla: 'proveedor', columnasCatalogo: ['nombre', 'ruc', 'contacto', 'telefono', 'direccion', 'activo'] },
];

export const CLAVE_SYNC_APLICANDO = 'sync_aplicando';

export const UUID_V4_SQL =
  "lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || " +
  "substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))";

export const NO_APLICANDO = `IFNULL((SELECT valor FROM configuracion_app WHERE clave = '${CLAVE_SYNC_APLICANDO}'), '0') <> '1'`;
export const MODO_NUBE = `IFNULL((SELECT valor FROM configuracion_app WHERE clave = 'modo_datos'), 'local') = 'nube'`;

export function sentenciasMigracion0045(): string[] {
  const s: string[] = [];
  for (const { tabla, columnasCatalogo } of TABLAS_CATALOGO_LOCAL) {
    // Se quitan los triggers de la 0044 mientras se rellena, para no tocar `actualizado_en` de nadie.
    s.push(`DROP TRIGGER IF EXISTS trg_${tabla}_actualizado_au;`);
    s.push(`DROP TRIGGER IF EXISTS trg_${tabla}_uuid_ai;`);

    s.push(`ALTER TABLE ${tabla} ADD COLUMN catalogo_en TEXT;`);
    s.push(`UPDATE ${tabla} SET catalogo_en = COALESCE(actualizado_en, datetime('now'));`);

    // Igual que en la 0044: cualquier cambio refresca `actualizado_en`. EXCEPTO cuando lo único que se movió
    // es el reloj interno `catalogo_en` (lo hacen los otros triggers de esta migración): así una fila que ya
    // trae su uuid y su fecha de cambio no pierde esa fecha al insertarse.
    s.push(
      `CREATE TRIGGER trg_${tabla}_actualizado_au AFTER UPDATE ON ${tabla}
       WHEN NEW.actualizado_en IS OLD.actualizado_en AND NEW.catalogo_en IS OLD.catalogo_en
       BEGIN
         UPDATE ${tabla} SET actualizado_en = datetime('now') WHERE rowid = NEW.rowid;
       END;`,
    );

    // Fila nueva: uuid + fechas (como en la 0044) + reloj de catálogo + aviso a la cola.
    // Una fila que BAJA de la nube ya trae uuid y catalogo_en, por eso no se anota.
    s.push(
      `CREATE TRIGGER trg_${tabla}_uuid_ai AFTER INSERT ON ${tabla}
       WHEN NEW.uuid IS NULL OR NEW.actualizado_en IS NULL OR NEW.catalogo_en IS NULL
       BEGIN
         UPDATE ${tabla}
            SET uuid = COALESCE(NEW.uuid, ${UUID_V4_SQL}),
                actualizado_en = COALESCE(NEW.actualizado_en, datetime('now')),
                catalogo_en = COALESCE(NEW.catalogo_en, datetime('now'))
          WHERE rowid = NEW.rowid;
         INSERT INTO cola_cambios (tabla, registro_uuid, operacion)
           SELECT '${tabla}', uuid, 'insertar' FROM ${tabla}
            WHERE rowid = NEW.rowid AND NEW.catalogo_en IS NULL AND ${NO_APLICANDO} AND ${MODO_NUBE};
       END;`,
    );

    // Cambió un dato de catálogo: avanza el reloj y se anota. (Cambiar solo stock o saldo NO entra aquí.)
    s.push(
      `CREATE TRIGGER trg_${tabla}_catalogo_au AFTER UPDATE OF ${columnasCatalogo.join(', ')} ON ${tabla}
       WHEN ${NO_APLICANDO} AND NEW.catalogo_en IS OLD.catalogo_en
       BEGIN
         UPDATE ${tabla} SET catalogo_en = datetime('now') WHERE rowid = NEW.rowid;
         INSERT INTO cola_cambios (tabla, registro_uuid, operacion)
           SELECT '${tabla}', uuid, 'actualizar' FROM ${tabla} WHERE rowid = NEW.rowid AND ${MODO_NUBE};
       END;`,
    );
  }
  s.push(`CREATE INDEX IF NOT EXISTS idx_cola_cambios_fila ON cola_cambios(tabla, registro_uuid);`);
  return s;
}
