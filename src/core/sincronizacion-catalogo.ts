/**
 * Vende Fácil — Sincronización con la nube: reglas puras (Etapas 3 y 4a)
 * ------------------------------------------------------------
 * Qué tablas y columnas se comparten con la nube, cómo se convierte cada valor entre el celular
 * (SQLite) y la nube (Postgres) y cómo se decide qué versión de una fila es la más nueva.
 *
 * Etapa 3  : catálogo (categoría, producto, cliente, proveedor).
 * Etapa 4a : ventas, líneas de venta, kardex (movimiento_inventario) y caja (movimiento_caja).
 *
 * NO se copian, se RECALCULAN en cada celular a partir de los movimientos:
 *   - producto.stock_actual        (cada movimiento del kardex viaja como un cambio: +3, −2)
 *   - movimiento_caja.saldo_resultante y movimiento_inventario.stock_resultante
 * Etapa 4b: fiados (deuda_cliente, pago_deuda, bitacora_anulacion_pago). Los saldos de deudas y de clientes NO se copian:
 *   viajan como cambios (un pago resta, anular un pago suma, anular la venta deja la deuda en 0), cada uno aplicado UNA vez.
 *   Las deudas antiguas traen un `ajuste_base` (lo ya reducido sin constar en los pagos) para partir del saldo real.
 * Etapa 4c: compras (compra y detalle_compra). Al modificar una compra la app BORRA sus líneas y crea otras: en la nube una línea
 *   borrada se marca con `eliminado_en` y los demás celulares la borran de su copia. El stock y la caja de una compra viajan con
 *   sus movimientos (kardex y caja), no con la compra.
 *
 * Reglas de conflicto:
 *   - Filas que se pueden corregir (catálogo, venta, caja): gana la de reloj más nuevo; con el mismo reloj, la de la nube.
 *   - Filas que NUNCA cambian (líneas de venta, kardex): si ya existe, no se toca. Así un movimiento nunca se aplica dos veces.
 */

export type TipoColumna = 'texto' | 'numero' | 'entero' | 'booleano' | 'fecha';

export interface ColumnaSync {
  nombre: string;
  tipo: TipoColumna;
  /** La columna es obligatoria en el celular pero tiene valor por defecto: si la nube no lo trae, se deja el del celular. */
  conDefecto?: boolean;
  /** Viaja a la nube pero NO es una columna del celular (ej. `ajuste_base`): se lee del resultado de la consulta local. */
  soloNube?: boolean;
}

export interface ReferenciaSync {
  /** Columna local con el id numérico (ej. producto.categoria_id). */
  columnaLocal: string;
  /** Columna en la nube con el uuid (ej. categoria_uuid). */
  columnaNube: string;
  /** Tabla a la que apunta. */
  tablaRef: string;
  /** Sin la fila a la que apunta, esta fila no se puede guardar: se espera a que llegue. */
  obligatoria?: boolean;
  /** Opcional, pero si la nube SÍ trae el uuid, la fila espera a que esa fila llegue (si no, quedaría sin vínculo). */
  esperarSiFalta?: boolean;
}

export interface TablaSync {
  /** Mismo nombre en el celular y en la nube. */
  tabla: string;
  columnas: ColumnaSync[];
  referencias?: ReferenciaSync[];
  /** Qué columna del celular es el reloj de «gana el último». */
  reloj: 'catalogo_en' | 'actualizado_en';
  /** Filas que nunca cambian una vez creadas (líneas de venta, kardex). */
  inmutable?: boolean;
  /** Lleva `abono_id` (contador local): en la nube se agrupa por `abono_uuid`. */
  abono?: boolean;
  /** Columnas que se calculan al subir: nombre en la nube → SQL (la fila local se llama `t`). */
  columnasCalculadas?: Record<string, string>;
}

const t = (nombre: string): ColumnaSync => ({ nombre, tipo: 'texto' });
const n = (nombre: string): ColumnaSync => ({ nombre, tipo: 'numero' });
const b = (nombre: string): ColumnaSync => ({ nombre, tipo: 'booleano' });
const f = (nombre: string): ColumnaSync => ({ nombre, tipo: 'fecha' });
const d = (columna: ColumnaSync): ColumnaSync => ({ ...columna, conDefecto: true });

const e = (nombre: string): ColumnaSync => ({ nombre, tipo: 'entero' });

/** El ORDEN importa: categoria va antes de producto (el producto apunta a su categoría). */
export const TABLAS_CATALOGO: ReadonlyArray<TablaSync> = [
  { tabla: 'categoria', reloj: 'catalogo_en', columnas: [t('nombre'), d(b('activo')), f('creado_en')] },
  {
    tabla: 'producto',
    reloj: 'catalogo_en',
    columnas: [
      t('nombre'), t('codigo'), n('precio_venta'), n('costo'), d(n('stock_minimo')), d(b('controla_stock')), d(t('tipo')),
      d(t('unidad_medida')), d(t('forma_venta')), t('unidad_entera'), t('unidad_fraccion'),
      e('factor_fraccion'), n('precio_fraccion'), t('alias'), d(b('activo')), f('creado_en'),
    ],
    referencias: [{ columnaLocal: 'categoria_id', columnaNube: 'categoria_uuid', tablaRef: 'categoria' }],
  },
  {
    tabla: 'cliente',
    reloj: 'catalogo_en',
    columnas: [t('nombre'), t('documento'), t('telefono'), t('direccion'), d(b('activo')), t('fecha_compromiso'), t('ultimo_recordatorio_en'), f('creado_en')],
  },
  { tabla: 'proveedor', reloj: 'catalogo_en', columnas: [t('nombre'), t('ruc'), t('contacto'), t('telefono'), t('direccion'), d(b('activo'))] },
];

/**
 * Ventas, kardex y caja. `fecha_hora` viaja como TEXTO, tal cual la anota el celular (hora local), para que
 * ninguna zona horaria la corra. Las relaciones con compras (`compra_id`) viajan aunque las compras aún no se
 * sincronicen (llegan en la Etapa 4c): si la compra no existe en el celular, queda sin vínculo.
 */
export const TABLAS_VENTAS: ReadonlyArray<TablaSync> = [
  {
    tabla: 'venta',
    reloj: 'actualizado_en',
    columnas: [
      d(t('fecha_hora')), t('metodo_pago'), n('subtotal'), n('total'), d(n('ganancia_estimada')), d(b('anulada')),
      t('motivo_anulacion'), t('telefono_whatsapp'), t('cliente_nombre_libre'), d(t('tipo_comprobante')), t('serie'),
      e('numero_comprobante'), t('fecha_anulacion'), t('dispositivo_id'), f('creado_en'),
    ],
    referencias: [{ columnaLocal: 'cliente_id', columnaNube: 'cliente_uuid', tablaRef: 'cliente' }],
  },
  {
    tabla: 'detalle_venta',
    reloj: 'actualizado_en',
    inmutable: true,
    columnas: [
      n('cantidad'), n('precio_unitario'), n('costo_unitario'), n('subtotal'), n('ganancia_linea'),
      t('descripcion'), t('unidad'), d(e('factor_stock')),
    ],
    referencias: [
      { columnaLocal: 'venta_id', columnaNube: 'venta_uuid', tablaRef: 'venta', obligatoria: true },
      { columnaLocal: 'producto_id', columnaNube: 'producto_uuid', tablaRef: 'producto', obligatoria: true },
    ],
  },
];

/**
 * Compras. Se sincronizan ANTES que el kardex y la caja, porque sus movimientos apuntan a la compra.
 * `detalle_compra` puede traer `eliminado_en`: esa línea se borró en otro celular (ver `sincronizador-catalogo.ts`).
 */
export const TABLAS_COMPRAS: ReadonlyArray<TablaSync> = [
  {
    tabla: 'compra',
    reloj: 'actualizado_en',
    columnas: [
      t('comprobante'), t('proveedor_nombre_libre'), d(t('fecha')), n('total'), d(t('estado')), t('nota'), t('metodo_pago'),
      t('motivo_anulacion'), t('fecha_anulacion'), t('fecha_modificacion'), t('dispositivo_id'),
    ],
    referencias: [{ columnaLocal: 'proveedor_id', columnaNube: 'proveedor_uuid', tablaRef: 'proveedor', esperarSiFalta: true }],
  },
  {
    tabla: 'detalle_compra',
    reloj: 'actualizado_en',
    columnas: [n('cantidad'), n('costo_unitario'), n('subtotal'), t('descripcion'), t('unidad'), d(e('factor_stock'))],
    referencias: [
      { columnaLocal: 'compra_id', columnaNube: 'compra_uuid', tablaRef: 'compra', obligatoria: true },
      { columnaLocal: 'producto_id', columnaNube: 'producto_uuid', tablaRef: 'producto', obligatoria: true },
    ],
  },
];

/** El kardex va después de ventas y compras: sus movimientos apuntan a una u otra. */
export const TABLAS_KARDEX: ReadonlyArray<TablaSync> = [
  {
    tabla: 'movimiento_inventario',
    reloj: 'actualizado_en',
    inmutable: true,
    columnas: [t('tipo'), n('cantidad'), t('motivo'), d(t('fecha_hora')), t('dispositivo_id')],
    referencias: [
      { columnaLocal: 'producto_id', columnaNube: 'producto_uuid', tablaRef: 'producto', obligatoria: true },
      { columnaLocal: 'venta_id', columnaNube: 'venta_uuid', tablaRef: 'venta' },
      { columnaLocal: 'compra_id', columnaNube: 'compra_uuid', tablaRef: 'compra' },
    ],
  },
];

/**
 * Fiados. `ajuste_base` de una deuda = lo que ya se le descontó SIN que conste en los pagos (datos antiguos). Casi siempre 0.
 * Quien recibe la deuda parte de `monto − ajuste_base` y luego aplica cada pago: así llega al mismo saldo real.
 */
const AJUSTE_BASE_SQL =
  '(CASE WHEN COALESCE((SELECT v.anulada FROM venta v WHERE v.id = t.venta_id), 0) = 1 THEN 0 ' +
  'ELSE ROUND((t.monto - t.saldo_pendiente) - COALESCE((SELECT SUM(p.monto) FROM pago_deuda p WHERE p.deuda_id = t.id AND p.anulado = 0), 0), 2) END)';

export const TABLAS_FIADOS: ReadonlyArray<TablaSync> = [
  {
    tabla: 'deuda_cliente',
    reloj: 'actualizado_en',
    inmutable: true,
    columnas: [n('monto'), { nombre: 'ajuste_base', tipo: 'numero', soloNube: true }, d(t('fecha'))],
    columnasCalculadas: { ajuste_base: AJUSTE_BASE_SQL },
    referencias: [
      { columnaLocal: 'cliente_id', columnaNube: 'cliente_uuid', tablaRef: 'cliente', obligatoria: true },
      { columnaLocal: 'venta_id', columnaNube: 'venta_uuid', tablaRef: 'venta', esperarSiFalta: true },
    ],
  },
  {
    tabla: 'pago_deuda',
    reloj: 'actualizado_en',
    abono: true,
    columnas: [
      n('monto'), t('metodo_pago'), t('nota'), d(b('anulado')), t('motivo_anulacion'), t('fecha_anulacion'), d(t('fecha')), t('dispositivo_id'),
    ],
    referencias: [
      { columnaLocal: 'cliente_id', columnaNube: 'cliente_uuid', tablaRef: 'cliente', obligatoria: true },
      { columnaLocal: 'deuda_id', columnaNube: 'deuda_uuid', tablaRef: 'deuda_cliente', esperarSiFalta: true },
    ],
  },
  {
    tabla: 'bitacora_anulacion_pago',
    reloj: 'actualizado_en',
    inmutable: true,
    columnas: [t('cliente_nombre'), n('monto'), t('metodo_pago'), t('fecha_pago'), t('motivo'), t('detalle'), t('fecha_anulacion')],
    referencias: [{ columnaLocal: 'cliente_id', columnaNube: 'cliente_uuid', tablaRef: 'cliente' }],
  },
];

/** La caja va al final: sus cobros apuntan a abonos (pagos) que tienen que haber llegado antes. */
export const TABLAS_CAJA: ReadonlyArray<TablaSync> = [
  {
    tabla: 'movimiento_caja',
    reloj: 'actualizado_en',
    abono: true,
    columnas: [
      t('tipo'), n('monto'), t('concepto'), t('metodo_pago'), d(b('pago_anulado')), d(t('clase')),
      d(t('fecha_hora')), t('dispositivo_id'),
    ],
    referencias: [
      { columnaLocal: 'venta_id', columnaNube: 'venta_uuid', tablaRef: 'venta' },
      { columnaLocal: 'compra_id', columnaNube: 'compra_uuid', tablaRef: 'compra' },
      { columnaLocal: 'cliente_id', columnaNube: 'cliente_uuid', tablaRef: 'cliente' },
    ],
  },
];

/** Todo lo que se sincroniza, en el orden en que se sube y se baja (primero las tablas de las que dependen las demás). */
export const TABLAS_SINCRONIZADAS: ReadonlyArray<TablaSync> = [
  ...TABLAS_CATALOGO,
  ...TABLAS_VENTAS,
  ...TABLAS_COMPRAS,
  ...TABLAS_KARDEX,
  ...TABLAS_FIADOS,
  ...TABLAS_CAJA,
];
export const NOMBRES_TABLAS_SINCRONIZADAS: ReadonlyArray<string> = TABLAS_SINCRONIZADAS.map((x) => x.tabla);
/** Alias de la Etapa 3. */
export const NOMBRES_TABLAS_CATALOGO: ReadonlyArray<string> = TABLAS_CATALOGO.map((x) => x.tabla);

// ---------------------------------------------------------------------------------------------
// Fechas: el celular guarda 'YYYY-MM-DD HH:MM:SS' (UTC); la nube usa ISO 8601.
// ---------------------------------------------------------------------------------------------

const FORMATO_LOCAL = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/;

/** '2026-11-28 18:39:00' → '2026-11-28T18:39:00Z'. Devuelve null si no se entiende. */
export function fechaLocalANube(valor: unknown): string | null {
  if (typeof valor !== 'string' || !valor) return null;
  const m = FORMATO_LOCAL.exec(valor.trim());
  if (m) return `${m[1]}T${m[2]}Z`;
  const fecha = new Date(valor);
  return Number.isNaN(fecha.getTime()) ? null : fecha.toISOString();
}

/** '2026-11-28T18:39:00.123456+00:00' → '2026-11-28 18:39:00' (a segundos, en UTC). Null si no se entiende. */
export function fechaNubeALocal(valor: unknown): string | null {
  if (typeof valor !== 'string' || !valor) return null;
  const fecha = new Date(valor);
  if (Number.isNaN(fecha.getTime())) return null;
  return fecha.toISOString().slice(0, 19).replace('T', ' ');
}

// ---------------------------------------------------------------------------------------------
// Valores
// ---------------------------------------------------------------------------------------------

function valorLocalANube(tipo: TipoColumna, valor: unknown): unknown {
  if (valor === null || valor === undefined) return null;
  switch (tipo) {
    case 'booleano':
      return Number(valor) === 1;
    case 'numero':
    case 'entero':
      return Number(valor);
    case 'fecha':
      return fechaLocalANube(valor);
    default:
      return String(valor);
  }
}

function valorNubeALocal(tipo: TipoColumna, valor: unknown): unknown {
  if (valor === null || valor === undefined) return null;
  switch (tipo) {
    case 'booleano':
      return valor === true || valor === 1 || valor === 'true' ? 1 : 0;
    case 'numero':
      return Number(valor);
    case 'entero':
      return Math.round(Number(valor));
    case 'fecha':
      return fechaNubeALocal(valor);
    default:
      return String(valor);
  }
}

/** Nombre con el que la consulta local trae el uuid de la fila a la que apunta cada referencia. */
export function aliasReferencia(ref: ReferenciaSync): string {
  return `ref_${ref.columnaNube}`;
}

/**
 * Fila del celular (con `uuid`, `reloj` y un `ref_<columna>` por cada relación, ya resueltos) → fila para la nube.
 * `dispositivoLocal` rellena `dispositivo_id` en filas viejas que aún no lo tenían.
 */
export function filaLocalANube(
  def: TablaSync,
  fila: Record<string, unknown>,
  negocioId: string,
  dispositivoLocal: string | null = null,
): Record<string, unknown> {
  const salida: Record<string, unknown> = {
    negocio_id: negocioId,
    id: fila.uuid,
    actualizado_en: fechaLocalANube(fila.reloj),
  };
  for (const columna of def.columnas) {
    let valor = valorLocalANube(columna.tipo, fila[columna.nombre]);
    if (columna.nombre === 'dispositivo_id' && valor === null) valor = dispositivoLocal;
    // Una fecha ilegible se omite para que la nube use su valor por defecto (no puede ir en null).
    if (columna.tipo === 'fecha' && valor === null) continue;
    salida[columna.nombre] = valor;
  }
  for (const ref of def.referencias ?? []) salida[ref.columnaNube] = fila[aliasReferencia(ref)] ?? null;
  if (def.abono) salida.abono_uuid = fila.ref_abono_uuid ?? null;
  return salida;
}

export interface FilaNubeConvertida {
  uuid: string;
  /** Reloj de la fila en la nube, en formato del celular. */
  reloj: string;
  valores: Record<string, unknown>;
  /** uuid de cada fila a la que apunta (null si no apunta a ninguna). */
  referencias: { ref: ReferenciaSync; uuid: string | null }[];
  /** Valores que solo existen en la nube (ej. `ajuste_base`). */
  extras: Record<string, unknown>;
  /** Grupo de abono al que pertenece (pagos y cobros de caja). */
  abonoUuid: string | null;
}

/** Fila de la nube → valores listos para el celular. Devuelve un texto si la fila no sirve. */
export function filaNubeALocal(def: TablaSync, fila: Record<string, unknown>): FilaNubeConvertida | string {
  const uuid = typeof fila.id === 'string' ? fila.id : '';
  if (!uuid) return 'la fila no trae identificador';
  const reloj = fechaNubeALocal(fila.actualizado_en);
  if (!reloj) return 'la fila no trae fecha de cambio';
  const valores: Record<string, unknown> = {};
  const extras: Record<string, unknown> = {};
  for (const columna of def.columnas) {
    const valor = valorNubeALocal(columna.tipo, fila[columna.nombre]);
    if (columna.soloNube) {
      extras[columna.nombre] = valor;
      continue;
    }
    // Una fecha de creación ausente, o un valor ausente con predeterminado en el celular, se dejan como están.
    if ((columna.tipo === 'fecha' || columna.conDefecto) && valor === null) continue;
    valores[columna.nombre] = valor;
  }
  const referencias = (def.referencias ?? []).map((ref) => {
    const valor = fila[ref.columnaNube];
    return { ref, uuid: typeof valor === 'string' ? valor : null };
  });
  const abono = fila.abono_uuid;
  return { uuid, reloj, valores, referencias, extras, abonoUuid: def.abono && typeof abono === 'string' ? abono : null };
}

/**
 * ¿La versión de la nube debe reemplazar a la del celular?
 * Sí si es MÁS NUEVA o IGUAL (con el mismo reloj gana la nube, así todos los celulares terminan iguales).
 * Los relojes tienen el formato 'YYYY-MM-DD HH:MM:SS', que se compara bien como texto.
 */
export function laNubeGana(relojNube: string, relojLocal: string | null | undefined): boolean {
  if (!relojLocal) return true;
  return relojNube >= relojLocal;
}

// ---------------------------------------------------------------------------------------------
// Estado y textos para la pantalla
// ---------------------------------------------------------------------------------------------

export type FaseSincronizacion = 'inactiva' | 'sincronizando' | 'al-dia' | 'con-avisos' | 'error' | 'sin-negocio';

export interface ResumenSincronizacion {
  subidos: number;
  bajados: number;
  omitidos: number;
  avisos: string[];
}

export function textoEstadoSincronizacion(
  fase: FaseSincronizacion,
  pendientes: number,
  ultimaOk: string | null,
  mensaje: string | null,
): string {
  switch (fase) {
    case 'sincronizando':
      return 'Sincronizando…';
    case 'sin-negocio':
      return 'Esta cuenta no pertenece a ningún negocio activo.';
    case 'error':
      return mensaje ?? 'No se pudo sincronizar. Se reintentará solo.';
    case 'con-avisos':
      return mensaje ?? 'Se sincronizó, pero algunas filas no se pudieron aplicar.';
    case 'al-dia':
      return pendientes > 0
        ? `${pendientes} cambio${pendientes === 1 ? '' : 's'} por subir.`
        : ultimaOk
          ? `Todo al día. Última sincronización: ${ultimaOk.slice(11, 16)}.`
          : 'Todo al día.';
    default:
      return pendientes > 0 ? `${pendientes} cambio${pendientes === 1 ? '' : 's'} esperando conexión.` : 'Aún no se ha sincronizado.';
  }
}
