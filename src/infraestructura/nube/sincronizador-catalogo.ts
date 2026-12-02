/**
 * Vende Fácil — Motor de sincronización (Etapas 3 y 4a)
 * ------------------------------------------------------------
 * Sube lo que cambió en este celular y baja lo que cambió en los demás, para el catálogo (categorías,
 * productos, clientes, proveedores) y para ventas, líneas de venta, kardex y caja.
 *
 *  SUBIR  : lo que los triggers anotaron en `cola_cambios` (ver migracion-0045/0046) → a la nube.
 *           Si falla algo, nada se marca como enviado y se reintenta entero (subir dos veces es inofensivo).
 *  BAJAR  : se piden las filas con `servidor_en` desde la última vez (cursor guardado en este celular) y se
 *           aplican. Mientras se aplican, `sync_aplicando` = 1 para que los triggers NO las anoten como
 *           cambios locales (si no, se subirían de vuelta y los celulares se pasarían la misma fila para siempre).
 *
 * FIADOS (4b): los saldos de deudas y de clientes tampoco se copian; se mueven con cambios aplicados UNA vez:
 *   un pago nuevo resta, anular un pago suma, anular la venta deja su deuda en 0 (igual que hace la app en cada celular).
 *   Una deuda que llega parte de `monto − ajuste_base` (lo ya reducido en datos antiguos sin constar en los pagos).
 *
 * BORRADOS (4c): al modificar una compra, la app borra sus líneas. Cada borrado queda anotado como «eliminar»; al subir, la
 *   nube marca esa fila con `eliminado_en` (nunca se borra de verdad) y quien la baja la borra de su copia.
 *
 * STOCK y CAJA no se copian, se recalculan:
 *   - Cada movimiento del kardex que BAJA de la nube se aplica UNA sola vez como cambio sobre el stock del
 *     producto (+3, −2). Un movimiento hecho aquí nunca se vuelve a aplicar, porque su fila ya existe.
 *   - Al bajar movimientos de caja se recalcula el saldo acumulado en orden de fecha (caja única).
 *
 * Una fila que no se pueda aplicar no detiene nada: se avisa y se sigue. Si le falta algo de lo que depende
 * (ej. una línea cuya venta aún no llegó) se ESPERA: el cursor no avanza y se reintenta en la próxima vuelta,
 * hasta `MAX_CICLOS_DIFERIDA` vueltas; pasadas esas, se omite con aviso para no trabar todo.
 *
 * Depende solo de las interfaces de abajo, para poder probarlo con cualquier SQLite.
 */
import {
  NOMBRES_TABLAS_SINCRONIZADAS,
  TABLAS_CATALOGO,
  TABLAS_SINCRONIZADAS,
  aliasReferencia,
  fechaLocalANube,
  filaLocalANube,
  filaNubeALocal,
  laNubeGana,
  type ResumenSincronizacion,
  type TablaSync,
} from '../../core/sincronizacion-catalogo';
import { ahoraLocalSql } from '../../core/tiempo';
import { CLAVE_SYNC_APLICANDO } from '../sqlite/migracion-0045';

/** Lo mínimo que se necesita de la base local (la cumple `BaseDatosLocal`). */
export interface BdSincronizable {
  consultar<Fila = Record<string, unknown>>(sql: string, parametros?: unknown[]): Fila[];
  ejecutar(sql: string, parametros?: unknown[]): void;
  transaccion<T>(fn: () => T): T;
}

/** Lo mínimo que se necesita de la nube (la cumple `ClienteNube`). */
export interface NubeSincronizable {
  insertarOActualizar(
    tabla: string,
    filas: Record<string, unknown>[],
    columnasUnicas: string,
    opciones?: { ignorarDuplicados?: boolean },
  ): Promise<void>;
  seleccionar<Fila>(tabla: string, consulta: string): Promise<Fila[]>;
  /** Cambia columnas de las filas que cumplen el filtro; devuelve cuántas cambió. */
  actualizar(tabla: string, filtros: string, cambios: Record<string, unknown>): Promise<number>;
}

export const CLAVE_SYNC_NEGOCIO = 'sync_negocio_id';
export const CLAVE_SYNC_ULTIMA_OK = 'sync_ultima_ok';
export const PREFIJO_CURSOR = 'sync_cursor:';
export const PREFIJO_DIFERIDA = 'sync_diferida:';
/** Vueltas que se espera a que llegue lo que falta antes de omitir una fila. */
export const MAX_CICLOS_DIFERIDA = 20;
export const MOTIVO_INVENTARIO_INICIAL = 'Inventario inicial (sincronización)';

const LOTE_SUBIDA = 200;
const LOTE_BORRADOS = 50;
const PAGINA_BAJADA = 500;
const LISTA_TABLAS_SQL = NOMBRES_TABLAS_SINCRONIZADAS.map((x) => `'${x}'`).join(', ');

export interface OpcionesSincronizador {
  /** false si el multi-celular está vencido: solo se baja, no se sube. */
  puedeSubir: boolean;
  /** Id de este celular: se anota en las ventas y movimientos viejos que aún no lo tenían. */
  dispositivoId?: string | null;
}

type ResultadoFila = 'aplicada' | 'omitida' | 'diferida' | 'error';

/** Cuántas filas distintas esperan subir. No necesita internet. */
export function contarPendientes(bd: BdSincronizable): number {
  const fila = bd.consultar<{ n: number }>(
    `SELECT COUNT(*) AS n FROM (SELECT DISTINCT tabla, registro_uuid FROM cola_cambios WHERE enviado_en IS NULL AND tabla IN (${LISTA_TABLAS_SQL}))`,
  )[0];
  return fila?.n ?? 0;
}

const redondear = (valor: number, decimales: number): number => {
  const factor = 10 ** decimales;
  return Math.round(valor * factor) / factor;
};

/** Mismos estados que usa la app: pendiente (nada pagado), pagada_parcial, pagada. */
const estadoDeDeuda = (saldo: number, monto: number): string => (saldo <= 0 ? 'pagada' : saldo >= monto ? 'pendiente' : 'pagada_parcial');

const relojSql = (def: TablaSync, alias = ''): string => {
  const p = alias ? `${alias}.` : '';
  return def.reloj === 'catalogo_en' ? `COALESCE(${p}catalogo_en, ${p}actualizado_en)` : `${p}actualizado_en`;
};

export class SincronizadorCatalogo {
  /** Fecha más antigua de los movimientos de caja que bajaron en esta vuelta (para recalcular el saldo). */
  private cajaDesde: string | null = null;

  constructor(
    private readonly bd: BdSincronizable,
    private readonly nube: NubeSincronizable,
    private readonly negocioId: string,
    private readonly opciones: OpcionesSincronizador,
  ) {}

  pendientes(): number {
    return contarPendientes(this.bd);
  }

  /** Sube lo pendiente (si se puede) y baja lo nuevo. */
  async sincronizar(): Promise<ResumenSincronizacion> {
    const resumen: ResumenSincronizacion = { subidos: 0, bajados: 0, omitidos: 0, avisos: [] };
    this.prepararNegocio();
    if (this.opciones.puedeSubir) await this.subir(resumen);
    await this.bajar(resumen);
    this.escribirConfig(CLAVE_SYNC_ULTIMA_OK, this.ahora());
    this.bd.ejecutar(`DELETE FROM cola_cambios WHERE enviado_en IS NOT NULL AND enviado_en < datetime('now', '-7 days')`);
    return resumen;
  }

  /**
   * «Subir mis datos a la nube»: deja el inventario de cada producto como un movimiento de «inventario inicial»
   * (para que los demás celulares partan del mismo stock) y anota TODO: catálogo, ventas, kardex y caja. Después
   * sincroniza. Se sube TODA la historia a propósito: si se cortara (ej. últimos 12 meses), los demás celulares
   * arrancarían sin el saldo de caja ni el stock de lo anterior. El límite de 12 meses llegará como un archivado
   * que consolide esos saldos.
   */
  async subirTodo(): Promise<ResumenSincronizacion> {
    this.bd.transaccion(() => {
      this.registrarInventarioInicial();
      for (const def of TABLAS_SINCRONIZADAS) this.anotarTodo(def);
    });
    return this.sincronizar();
  }

  /** ¿La nube ya tiene datos de este negocio? (para avisar de duplicados antes de «subir todo») */
  async nubeTieneDatos(): Promise<boolean> {
    for (const def of TABLAS_SINCRONIZADAS) {
      const filas = await this.nube.seleccionar<{ id: string }>(def.tabla, `select=id&negocio_id=eq.${encodeURIComponent(this.negocioId)}&limit=1`);
      if (filas.length > 0) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------------------
  // Subir todo (primer celular)
  // ---------------------------------------------------------------------------------------

  /**
   * Para cada producto con control de stock, el stock actual menos lo que explican TODOS sus movimientos (lo que se va a
   * subir) queda como un ajuste: es el stock con el que se creó el producto, que nunca tuvo un movimiento.
   * Así: stock de otro celular = ese ajuste + los cambios que lleguen.
   */
  private registrarInventarioInicial(): void {
    const productos = this.bd.consultar<{ id: number; stock: number; suma: number }>(
      `SELECT p.id AS id, p.stock_actual AS stock,
              COALESCE((SELECT SUM(CASE m.tipo WHEN 'salida' THEN -m.cantidad ELSE m.cantidad END)
                          FROM movimiento_inventario m
                         WHERE m.producto_id = p.id), 0) AS suma
         FROM producto p WHERE p.controla_stock = 1`,
    );
    for (const p of productos) {
      const diferencia = redondear(p.stock - p.suma, 4);
      if (Math.abs(diferencia) < 0.0001) continue;
      this.bd.ejecutar(
        `INSERT INTO movimiento_inventario (producto_id, tipo, cantidad, motivo, stock_resultante, fecha_hora) VALUES (?, 'ajuste', ?, ?, ?, ?)`,
        [p.id, diferencia, MOTIVO_INVENTARIO_INICIAL, p.stock, ahoraLocalSql()],
      );
    }
  }

  private anotarTodo(def: TablaSync): void {
    this.bd.ejecutar(
      `INSERT INTO cola_cambios (tabla, registro_uuid, operacion) SELECT '${def.tabla}', uuid, 'actualizar' FROM ${def.tabla} WHERE uuid IS NOT NULL`,
    );
  }

  // ---------------------------------------------------------------------------------------
  // Subir
  // ---------------------------------------------------------------------------------------

  private async subir(resumen: ResumenSincronizacion): Promise<void> {
    const tope = this.bd.consultar<{ m: number | null }>(
      `SELECT MAX(id) AS m FROM cola_cambios WHERE enviado_en IS NULL AND tabla IN (${LISTA_TABLAS_SQL})`,
    )[0]?.m;
    if (!tope) return;

    const uuidsPorTabla = new Map<string, Set<string>>();
    const anotados = this.bd.consultar<{ tabla: string; registro_uuid: string }>(
      `SELECT DISTINCT tabla, registro_uuid FROM cola_cambios WHERE enviado_en IS NULL AND id <= ? AND tabla IN (${LISTA_TABLAS_SQL})`,
      [tope],
    );
    for (const a of anotados) {
      if (!uuidsPorTabla.has(a.tabla)) uuidsPorTabla.set(a.tabla, new Set());
      uuidsPorTabla.get(a.tabla)?.add(a.registro_uuid);
    }

    const filasPorTabla = new Map<string, Record<string, unknown>[]>();
    for (const def of TABLAS_SINCRONIZADAS) {
      filasPorTabla.set(def.tabla, this.leerFilasLocales(def, [...(uuidsPorTabla.get(def.tabla) ?? [])]));
    }

    // Las categorías a las que apuntan los productos que se suben tienen que estar en la nube.
    const defCategoria = TABLAS_CATALOGO.find((d) => d.tabla === 'categoria');
    if (defCategoria) {
      const yaIncluidas = new Set((filasPorTabla.get('categoria') ?? []).map((f) => String(f.uuid)));
      const faltantes = new Set<string>();
      for (const fila of filasPorTabla.get('producto') ?? []) {
        const ref = fila.ref_categoria_uuid;
        if (typeof ref === 'string' && !yaIncluidas.has(ref)) faltantes.add(ref);
      }
      if (faltantes.size > 0) filasPorTabla.get('categoria')?.push(...this.leerFilasLocales(defCategoria, [...faltantes]));
    }

    for (const def of TABLAS_SINCRONIZADAS) {
      const filas = (filasPorTabla.get(def.tabla) ?? []).map((f) => filaLocalANube(def, f, this.negocioId, this.opciones.dispositivoId ?? null));
      for (let i = 0; i < filas.length; i += LOTE_SUBIDA) {
        await this.nube.insertarOActualizar(def.tabla, filas.slice(i, i + LOTE_SUBIDA), 'negocio_id,id', { ignorarDuplicados: def.inmutable === true });
      }
      resumen.subidos += filas.length;
    }

    await this.subirBorrados(tope, resumen);

    // Recién ahora (todo subió bien) se marca como enviado. Lo anotado mientras tanto queda para la próxima.
    this.bd.ejecutar(
      `UPDATE cola_cambios SET enviado_en = datetime('now') WHERE enviado_en IS NULL AND id <= ? AND tabla IN (${LISTA_TABLAS_SQL})`,
      [tope],
    );
  }

  /**
   * Líneas que se borraron en este celular: en la nube se marcan con `eliminado_en`. Si la línea nunca llegó a subirse
   * (se creó y se borró antes de sincronizar), no hay nada que marcar y el cambio simplemente no encuentra filas.
   */
  private async subirBorrados(tope: number, resumen: ResumenSincronizacion): Promise<void> {
    const borrados = this.bd.consultar<{ tabla: string; registro_uuid: string }>(
      `SELECT DISTINCT tabla, registro_uuid FROM cola_cambios WHERE enviado_en IS NULL AND id <= ? AND operacion = 'eliminar' AND tabla IN (${LISTA_TABLAS_SQL})`,
      [tope],
    );
    if (borrados.length === 0) return;
    const marca = fechaLocalANube(this.ahora());
    const porTabla = new Map<string, string[]>();
    for (const b of borrados) porTabla.set(b.tabla, [...(porTabla.get(b.tabla) ?? []), b.registro_uuid]);
    for (const [tabla, uuids] of porTabla) {
      for (let i = 0; i < uuids.length; i += LOTE_BORRADOS) {
        const lote = uuids.slice(i, i + LOTE_BORRADOS);
        await this.nube.actualizar(tabla, `negocio_id=eq.${encodeURIComponent(this.negocioId)}&id=in.(${lote.map(encodeURIComponent).join(',')})`, {
          eliminado_en: marca,
          actualizado_en: marca,
        });
        resumen.subidos += lote.length;
      }
    }
  }

  private leerFilasLocales(def: TablaSync, uuids: string[]): Record<string, unknown>[] {
    const salida: Record<string, unknown>[] = [];
    const referencias =
      (def.referencias ?? [])
        .map((ref) => `, (SELECT r.uuid FROM ${ref.tablaRef} r WHERE r.id = t.${ref.columnaLocal}) AS ${aliasReferencia(ref)}`)
        .join('') +
      // Un abono se identifica por el uuid de su primera porción (el contador `abono_id` solo vale en este celular).
      (def.abono ? ', (SELECT p2.uuid FROM pago_deuda p2 WHERE p2.abono_id = t.abono_id ORDER BY p2.id LIMIT 1) AS ref_abono_uuid' : '') +
      Object.entries(def.columnasCalculadas ?? {})
        .map(([alias, sql]) => `, ${sql} AS ${alias}`)
        .join('');
    for (let i = 0; i < uuids.length; i += LOTE_SUBIDA) {
      const lote = uuids.slice(i, i + LOTE_SUBIDA);
      salida.push(
        ...this.bd.consultar<Record<string, unknown>>(
          `SELECT t.*, ${relojSql(def, 't')} AS reloj${referencias} FROM ${def.tabla} t WHERE t.uuid IN (${lote.map(() => '?').join(', ')})`,
          lote,
        ),
      );
    }
    return salida;
  }

  // ---------------------------------------------------------------------------------------
  // Bajar
  // ---------------------------------------------------------------------------------------

  private async bajar(resumen: ResumenSincronizacion): Promise<void> {
    for (const def of TABLAS_SINCRONIZADAS) {
      const claveCursor = `${PREFIJO_CURSOR}${def.tabla}`;
      const claveDiferida = `${PREFIJO_DIFERIDA}${def.tabla}`;
      const ciclosEsperando = Number(this.leerConfig(claveDiferida) ?? 0);
      let cursor = this.leerConfig(claveCursor);
      let bloqueada = false;
      this.cajaDesde = null;

      for (;;) {
        const filtro = cursor ? `&servidor_en=gte.${encodeURIComponent(cursor)}` : '';
        const filas = await this.nube.seleccionar<Record<string, unknown>>(
          def.tabla,
          `select=*&negocio_id=eq.${encodeURIComponent(this.negocioId)}${filtro}&order=servidor_en.asc&limit=${PAGINA_BAJADA}`,
        );
        if (filas.length === 0) break;
        const pagina = this.aplicarPagina(def, filas, claveCursor, cursor, ciclosEsperando < MAX_CICLOS_DIFERIDA, resumen);
        if (pagina.bloqueada) {
          bloqueada = true;
          break;
        }
        if (filas.length < PAGINA_BAJADA || pagina.nuevoCursor === cursor) break;
        cursor = pagina.nuevoCursor;
      }

      if (def.tabla === 'movimiento_caja' && this.cajaDesde) this.recalcularCaja(this.cajaDesde);

      if (bloqueada) this.escribirConfig(claveDiferida, String(ciclosEsperando + 1));
      else if (ciclosEsperando > 0) this.bd.ejecutar('DELETE FROM configuracion_app WHERE clave = ?', [claveDiferida]);
    }
  }

  /** Mete la bandera «aplicando» y corre `fn` dentro de una transacción (si algo falla, todo vuelve atrás). */
  private conBandera(fn: () => void): void {
    this.bd.transaccion(() => {
      this.bd.ejecutar(
        `INSERT INTO configuracion_app (clave, valor) VALUES (?, '1') ON CONFLICT(clave) DO UPDATE SET valor = '1'`,
        [CLAVE_SYNC_APLICANDO],
      );
      fn();
      this.bd.ejecutar('DELETE FROM configuracion_app WHERE clave = ?', [CLAVE_SYNC_APLICANDO]);
    });
  }

  private aplicarPagina(
    def: TablaSync,
    filas: Record<string, unknown>[],
    claveCursor: string,
    cursorActual: string | null,
    puedeEsperar: boolean,
    resumen: ResumenSincronizacion,
  ): { nuevoCursor: string | null; bloqueada: boolean } {
    let nuevoCursor = cursorActual;
    let bloqueada = false;
    this.conBandera(() => {
      for (const fila of filas) {
        const resultado = this.aplicarFila(def, fila, resumen);
        if (resultado === 'diferida') {
          if (puedeEsperar) {
            bloqueada = true;
            resumen.avisos.push(`${def.tabla}: esperando datos relacionados que aún no llegan`);
            break;
          }
          resumen.avisos.push(`${def.tabla}: se omitió una fila porque los datos de los que depende nunca llegaron`);
        }
        const sello = fila.servidor_en;
        if (typeof sello === 'string') nuevoCursor = sello;
      }
      if (nuevoCursor && nuevoCursor !== cursorActual) this.escribirConfig(claveCursor, nuevoCursor);
    });
    return { nuevoCursor, bloqueada };
  }

  private aplicarFila(def: TablaSync, fila: Record<string, unknown>, resumen: ResumenSincronizacion): ResultadoFila {
    const convertida = filaNubeALocal(def, fila);
    if (typeof convertida === 'string') {
      resumen.avisos.push(`${def.tabla}: ${convertida}`);
      return 'error';
    }
    // Una fila marcada como eliminada en la nube: si aquí existe, se borra; si no existe, no se crea.
    if (fila.eliminado_en) {
      const existe = this.bd.consultar<{ uuid: string }>(`SELECT uuid FROM ${def.tabla} WHERE uuid = ?`, [convertida.uuid])[0];
      if (!existe) {
        resumen.omitidos += 1;
        return 'omitida';
      }
      try {
        this.bd.ejecutar(`DELETE FROM ${def.tabla} WHERE uuid = ?`, [convertida.uuid]);
        resumen.bajados += 1;
        return 'aplicada';
      } catch (error) {
        const motivo = error instanceof Error ? error.message : 'error desconocido';
        resumen.avisos.push(`${def.tabla}: no se pudo borrar una fila eliminada en otro celular (${motivo})`);
        return 'error';
      }
    }
    // Para detectar «esta fila acaba de anularse» se miran los valores que tenía el celular antes de cambiarla.
    const camposPrevios = def.tabla === 'pago_deuda' ? ', id, anulado, monto, deuda_id, cliente_id' : def.tabla === 'venta' ? ', id, anulada' : '';
    const local = this.bd.consultar<Record<string, unknown> & { reloj: string | null }>(
      `SELECT ${relojSql(def)} AS reloj${camposPrevios} FROM ${def.tabla} WHERE uuid = ?`,
      [convertida.uuid],
    )[0];
    // Lo que nunca cambia y ya está aquí no se toca (así un movimiento jamás se aplica dos veces).
    if (local && def.inmutable) {
      resumen.omitidos += 1;
      return 'omitida';
    }
    if (local && !laNubeGana(convertida.reloj, local.reloj)) {
      resumen.omitidos += 1; // el celular tiene una versión más nueva: ya subirá o ya subió
      return 'omitida';
    }

    const columnas = Object.keys(convertida.valores);
    const valores = columnas.map((c) => convertida.valores[c]);
    for (const { ref, uuid } of convertida.referencias) {
      const encontrada = uuid ? this.bd.consultar<{ id: number }>(`SELECT id FROM ${ref.tablaRef} WHERE uuid = ?`, [uuid])[0] : undefined;
      if ((ref.obligatoria || (ref.esperarSiFalta && uuid)) && !encontrada) return 'diferida';
      columnas.push(ref.columnaLocal);
      valores.push(encontrada?.id ?? null);
    }
    // El grupo de un abono se numera con el contador de ESTE celular (solo al crear la fila; después no se mueve).
    if (!local && convertida.abonoUuid) {
      columnas.push('abono_id');
      valores.push(this.abonoLocal(convertida.abonoUuid));
    }

    const relojes = def.reloj === 'catalogo_en' ? ['catalogo_en', 'actualizado_en'] : ['actualizado_en'];
    try {
      if (local) {
        this.bd.ejecutar(
          `UPDATE ${def.tabla} SET ${[...columnas, ...relojes].map((c) => `${c} = ?`).join(', ')} WHERE uuid = ?`,
          [...valores, ...relojes.map(() => convertida.reloj), convertida.uuid],
        );
        this.despuesDeActualizar(def, local, convertida.valores);
      } else {
        // Columnas obligatorias del celular que NO se copian (se calculan aquí): entran con su valor inicial.
        const calculadas = this.columnasCalculadasAlInsertar(def, convertida, columnas, valores);
        const todas = [...columnas, ...relojes, ...calculadas.map(([nombre]) => nombre)];
        this.bd.ejecutar(
          `INSERT INTO ${def.tabla} (uuid, ${todas.join(', ')}) VALUES (?, ${todas.map(() => '?').join(', ')})`,
          [convertida.uuid, ...valores, ...relojes.map(() => convertida.reloj), ...calculadas.map(([, valor]) => valor)],
        );
        this.despuesDeInsertar(def, convertida.uuid, convertida.valores, columnas, valores, calculadas);
      }
      resumen.bajados += 1;
      return 'aplicada';
    } catch (error) {
      const nombre = typeof convertida.valores.nombre === 'string' ? convertida.valores.nombre : convertida.uuid;
      const motivo = error instanceof Error ? error.message : 'error desconocido';
      resumen.avisos.push(`${def.tabla} «${nombre}»: no se pudo aplicar (${motivo})`);
      return 'error';
    }
  }

  /** Valores iniciales de las columnas que se calculan aquí: saldo de caja, stock resultante, saldo y estado de una deuda. */
  private columnasCalculadasAlInsertar(
    def: TablaSync,
    convertida: { valores: Record<string, unknown>; extras: Record<string, unknown> },
    columnas: string[],
    valores: unknown[],
  ): [string, unknown][] {
    if (def.tabla === 'movimiento_inventario') return [['stock_resultante', 0]];
    if (def.tabla === 'movimiento_caja') return [['saldo_resultante', 0]];
    if (def.tabla === 'deuda_cliente') {
      const monto = Number(convertida.valores.monto ?? 0);
      const ajuste = Number(convertida.extras.ajuste_base ?? 0);
      let saldo = redondear(Math.min(monto, Math.max(0, monto - ajuste)), 2);
      const ventaId = valores[columnas.indexOf('venta_id')];
      // Si la venta ya está anulada, su deuda nace en 0 (como la deja la app al anular).
      if (ventaId && this.bd.consultar<{ anulada: number }>('SELECT anulada FROM venta WHERE id = ?', [ventaId])[0]?.anulada === 1) saldo = 0;
      return [['saldo_pendiente', saldo], ['estado', estadoDeDeuda(saldo, monto)]];
    }
    return [];
  }

  /** Lo que hay que mover cuando entra una fila NUEVA de la nube: stock, saldo de caja, saldos de deudas y clientes. */
  private despuesDeInsertar(
    def: TablaSync,
    uuid: string,
    convertidos: Record<string, unknown>,
    columnas: string[],
    valores: unknown[],
    calculadas: [string, unknown][],
  ): void {
    const valor = (columna: string): unknown => valores[columnas.indexOf(columna)];
    if (def.tabla === 'movimiento_inventario') {
      const productoId = valor('producto_id');
      const cantidad = Number(convertidos.cantidad ?? 0);
      const cambio = convertidos.tipo === 'salida' ? -cantidad : cantidad;
      this.bd.ejecutar(`UPDATE producto SET stock_actual = ROUND(stock_actual + ?, 4) WHERE id = ? AND controla_stock = 1`, [cambio, productoId]);
      const stock = this.bd.consultar<{ s: number }>('SELECT stock_actual AS s FROM producto WHERE id = ?', [productoId])[0]?.s ?? 0;
      this.bd.ejecutar('UPDATE movimiento_inventario SET stock_resultante = ? WHERE uuid = ?', [stock, uuid]);
    }
    if (def.tabla === 'movimiento_caja') {
      const fecha = typeof convertidos.fecha_hora === 'string' ? convertidos.fecha_hora : null;
      if (fecha && (!this.cajaDesde || fecha < this.cajaDesde)) this.cajaDesde = fecha;
    }
    if (def.tabla === 'deuda_cliente') {
      // La deuda nace con su saldo real: el cliente debe ahora esa cantidad más.
      const saldo = Number(calculadas.find(([n]) => n === 'saldo_pendiente')?.[1] ?? 0);
      if (saldo > 0) this.moverCliente(Number(valor('cliente_id')), saldo);
    }
    if (def.tabla === 'pago_deuda') {
      const clienteId = Number(valor('cliente_id'));
      const deudaId = valor('deuda_id');
      // Un pago nuevo (no anulado) baja la deuda. Si llega ya anulado, su efecto neto es cero.
      if (convertidos.anulado !== 1 && typeof deudaId === 'number') this.moverDeuda(deudaId, -Number(convertidos.monto ?? 0));
      this.refrescarUltimoPago(clienteId);
    }
  }

  /** Lo que hay que mover cuando una fila que YA estaba aquí cambia por algo hecho en otro celular. */
  private despuesDeActualizar(def: TablaSync, antes: Record<string, unknown>, nuevos: Record<string, unknown>): void {
    // Un pago que se anuló en otro celular: la deuda vuelve a subir.
    if (def.tabla === 'pago_deuda' && antes.anulado === 0 && nuevos.anulado === 1) {
      if (typeof antes.deuda_id === 'number') this.moverDeuda(antes.deuda_id, Number(antes.monto ?? 0));
      if (typeof antes.cliente_id === 'number') this.refrescarUltimoPago(antes.cliente_id);
    }
    // Una venta al fiado que se anuló en otro celular: su deuda queda en 0.
    if (def.tabla === 'venta' && antes.anulada === 0 && nuevos.anulada === 1 && typeof antes.id === 'number') {
      this.anularDeudaDeVenta(antes.id);
    }
  }

  /** Cambia el saldo de una deuda (negativo = pago, positivo = pago anulado), sin pasar de 0 ni del monto. Mueve también al cliente. */
  private moverDeuda(deudaId: number, cambio: number): void {
    const deuda = this.bd.consultar<{ monto: number; saldo: number; cliente_id: number; venta_id: number | null }>(
      'SELECT monto, saldo_pendiente AS saldo, cliente_id, venta_id FROM deuda_cliente WHERE id = ?',
      [deudaId],
    )[0];
    if (!deuda) return;
    // La deuda de una venta anulada ya está en 0 y se queda así.
    if (deuda.venta_id && this.bd.consultar<{ anulada: number }>('SELECT anulada FROM venta WHERE id = ?', [deuda.venta_id])[0]?.anulada === 1) return;
    const nuevo = redondear(Math.min(deuda.monto, Math.max(0, deuda.saldo + cambio)), 2);
    const aplicado = redondear(nuevo - deuda.saldo, 2);
    if (aplicado === 0) return;
    this.bd.ejecutar('UPDATE deuda_cliente SET saldo_pendiente = ?, estado = ? WHERE id = ?', [nuevo, estadoDeDeuda(nuevo, deuda.monto), deudaId]);
    this.moverCliente(deuda.cliente_id, aplicado);
  }

  private anularDeudaDeVenta(ventaId: number): void {
    const deuda = this.bd.consultar<{ id: number; saldo: number; cliente_id: number }>(
      'SELECT id, saldo_pendiente AS saldo, cliente_id FROM deuda_cliente WHERE venta_id = ?',
      [ventaId],
    )[0];
    if (!deuda) return;
    this.bd.ejecutar(`UPDATE deuda_cliente SET saldo_pendiente = 0, estado = 'pagada' WHERE id = ?`, [deuda.id]);
    if (deuda.saldo > 0) this.moverCliente(deuda.cliente_id, -deuda.saldo);
  }

  private moverCliente(clienteId: number, cambio: number): void {
    this.bd.ejecutar('UPDATE cliente SET saldo_pendiente = MAX(0, ROUND(saldo_pendiente + ?, 2)) WHERE id = ?', [cambio, clienteId]);
    // Si ya no debe nada, la promesa de pago deja de tener sentido (igual que en la app).
    this.bd.ejecutar('UPDATE cliente SET fecha_compromiso = NULL WHERE id = ? AND saldo_pendiente <= 0 AND fecha_compromiso IS NOT NULL', [clienteId]);
  }

  private refrescarUltimoPago(clienteId: number): void {
    this.bd.ejecutar(
      'UPDATE cliente SET fecha_ultimo_pago = (SELECT MAX(fecha) FROM pago_deuda WHERE cliente_id = ? AND anulado = 0) WHERE id = ?',
      [clienteId, clienteId],
    );
  }

  /**
   * Número de abono de ESTE celular para un abono que se hizo en otro. Todas las porciones (y el cobro en caja) del mismo
   * abono reciben el mismo número, y queda anotado para las que lleguen después.
   */
  private abonoLocal(abonoUuid: string): number {
    const clave = `sync_abono:${abonoUuid}`;
    const guardado = this.leerConfig(clave);
    if (guardado) return Number(guardado);
    const propio = this.bd.consultar<{ abono_id: number }>('SELECT abono_id FROM pago_deuda WHERE uuid = ? AND abono_id IS NOT NULL', [abonoUuid])[0]?.abono_id;
    const maximo =
      this.bd.consultar<{ m: number | null }>(
        'SELECT MAX(m) AS m FROM (SELECT MAX(abono_id) AS m FROM pago_deuda UNION ALL SELECT MAX(abono_id) FROM movimiento_caja)',
      )[0]?.m ?? 0;
    const numero = propio ?? maximo + 1;
    this.escribirConfig(clave, String(numero));
    return numero;
  }

  /**
   * Caja única: desde la fecha de los movimientos que bajaron en adelante, vuelve a calcular el saldo acumulado
   * en orden (fecha, id). Tiene que coincidir con cómo se lee el saldo actual: la última fila por (fecha, id).
   */
  private recalcularCaja(desde: string): void {
    this.conBandera(() => {
      let saldo = this.bd.consultar<{ s: number }>(
        'SELECT saldo_resultante AS s FROM movimiento_caja WHERE fecha_hora < ? ORDER BY fecha_hora DESC, id DESC LIMIT 1',
        [desde],
      )[0]?.s ?? 0;
      const filas = this.bd.consultar<{ id: number; tipo: string; monto: number; saldo_resultante: number }>(
        'SELECT id, tipo, monto, saldo_resultante FROM movimiento_caja WHERE fecha_hora >= ? ORDER BY fecha_hora ASC, id ASC',
        [desde],
      );
      for (const f of filas) {
        saldo = redondear(saldo + (f.tipo === 'ingreso' ? f.monto : -f.monto), 2);
        if (saldo !== f.saldo_resultante) this.bd.ejecutar('UPDATE movimiento_caja SET saldo_resultante = ? WHERE id = ?', [saldo, f.id]);
      }
    });
  }

  // ---------------------------------------------------------------------------------------
  // Estado guardado en este celular (viaja con la base: así el cursor y los datos siempre van juntos)
  // ---------------------------------------------------------------------------------------

  /** Si esta base venía de otro negocio, los cursores no sirven: se baja todo de nuevo. */
  private prepararNegocio(): void {
    if (this.leerConfig(CLAVE_SYNC_NEGOCIO) === this.negocioId) return;
    this.bd.transaccion(() => {
      this.bd.ejecutar(`DELETE FROM configuracion_app WHERE clave LIKE '${PREFIJO_CURSOR}%' OR clave LIKE '${PREFIJO_DIFERIDA}%'`);
      this.escribirConfig(CLAVE_SYNC_NEGOCIO, this.negocioId);
    });
  }

  private leerConfig(clave: string): string | null {
    return this.bd.consultar<{ valor: string }>('SELECT valor FROM configuracion_app WHERE clave = ?', [clave])[0]?.valor ?? null;
  }

  private escribirConfig(clave: string, valor: string): void {
    this.bd.ejecutar('INSERT INTO configuracion_app (clave, valor) VALUES (?, ?) ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor', [clave, valor]);
  }

  private ahora(): string {
    return this.bd.consultar<{ a: string }>("SELECT datetime('now') AS a")[0]?.a ?? '';
  }
}
