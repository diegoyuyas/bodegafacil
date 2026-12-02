/**
 * Etapas 3, 4a y 4b: sincronización del catálogo, ventas, kardex, caja y fiados.
 * Dos «celulares» (cada uno con su SQLite real, con las migraciones y triggers de verdad) contra una
 * nube FALSA en memoria que aplica «gana el último». No necesita internet ni sql.js: usa el SQLite
 * que trae Node (node:sqlite, Node 22+).
 * Uso: npx tsx scripts/probar-sincronizacion-catalogo.ts
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  TABLAS_CATALOGO,
  fechaLocalANube,
  fechaNubeALocal,
  filaLocalANube,
  filaNubeALocal,
  laNubeGana,
  textoEstadoSincronizacion,
} from '../src/core/sincronizacion-catalogo';
import { ErrorNube } from '../src/infraestructura/nube/cliente-nube';
import { reservarSeriesLocales, type NubeRpc } from '../src/infraestructura/nube/reserva-series';
import { claveConflictoSerie, claveReservaSerie, errorSiSerieNoReservada } from '../src/core/series-nube';
import type { ConfiguracionRepositorio } from '../src/core/repositorios';
import { aplicarMigraciones, leerVersionEsquema } from '../src/infraestructura/sqlite/migraciones';
import { sentenciasMigracion0044 } from '../src/infraestructura/sqlite/migracion-0044';
import { sentenciasMigracion0045 } from '../src/infraestructura/sqlite/migracion-0045';
import {
  CLAVE_SYNC_NEGOCIO,
  MAX_CICLOS_DIFERIDA,
  MOTIVO_INVENTARIO_INICIAL,
  PREFIJO_CURSOR,
  SincronizadorCatalogo,
  contarPendientes,
  type BdSincronizable,
  type NubeSincronizable,
} from '../src/infraestructura/nube/sincronizador-catalogo';
import type { BaseDatosLocal } from '../src/infraestructura/sqlite/base-datos';

function afirmar(condicion: boolean, mensaje: string): void {
  if (!condicion) throw new Error(`❌ Falló: ${mensaje}`);
  console.log(`✅ ${mensaje}`);
}

// ---------------------------------------------------------------------------------------------
// SQLite de Node con la misma forma que BaseDatosLocal
// ---------------------------------------------------------------------------------------------
interface SentenciaNode {
  run(...parametros: unknown[]): unknown;
  all(...parametros: unknown[]): unknown[];
}
interface BaseNode {
  exec(sql: string): void;
  prepare(sql: string): SentenciaNode;
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (ruta: string) => BaseNode };

class BdNode implements BdSincronizable {
  private readonly db = new DatabaseSync(':memory:');
  ejecutar(sql: string, parametros: unknown[] = []): void {
    if (parametros.length === 0) this.db.exec(sql);
    else this.db.prepare(sql).run(...parametros);
  }
  consultar<Fila = Record<string, unknown>>(sql: string, parametros: unknown[] = []): Fila[] {
    return this.db.prepare(sql).all(...parametros) as Fila[];
  }
  transaccion<T>(fn: () => T): T {
    this.ejecutar('BEGIN');
    try {
      const resultado = fn();
      this.ejecutar('COMMIT');
      return resultado;
    } catch (error) {
      this.ejecutar('ROLLBACK');
      throw error;
    }
  }
}

const ESQUEMA = readFileSync(path.join(__dirname, '..', 'database', 'esquema.sql'), 'utf8');

function crearCelular(modoNube = true, dispositivo: string | null = null): BdNode {
  const bd = new BdNode();
  bd.ejecutar('PRAGMA foreign_keys = ON;');
  bd.ejecutar(ESQUEMA);
  aplicarMigraciones(bd as unknown as BaseDatosLocal);
  if (modoNube) bd.ejecutar("INSERT INTO configuracion_app (clave, valor) VALUES ('modo_datos', 'nube')");
  if (dispositivo) bd.ejecutar("INSERT INTO configuracion_app (clave, valor) VALUES ('device_id', ?)", [dispositivo]);
  return bd;
}

const uno = <T>(bd: BdNode, sql: string, parametros: unknown[] = []): T => {
  const fila = bd.consultar<T>(sql, parametros)[0];
  if (fila === undefined) throw new Error(`❌ Falló: la consulta no devolvió filas: ${sql}`);
  return fila;
};
const cuantos = (bd: BdNode, sql: string, parametros: unknown[] = []): number => uno<{ n: number }>(bd, sql, parametros).n;

// ---------------------------------------------------------------------------------------------
// Nube falsa: «gana el último» y servidor_en que solo avanza
// ---------------------------------------------------------------------------------------------
class NubeFalsa implements NubeSincronizable {
  readonly tablas = new Map<string, Map<string, Record<string, unknown>>>();
  private contador = 0;
  caida = false;
  subidas = 0;

  filas(tabla: string): Map<string, Record<string, unknown>> {
    if (!this.tablas.has(tabla)) this.tablas.set(tabla, new Map());
    return this.tablas.get(tabla) as Map<string, Record<string, unknown>>;
  }

  private sello(): string {
    this.contador += 1;
    return `2026-11-28T10:00:00.${String(this.contador).padStart(6, '0')}+00:00`;
  }

  /** Mete una fila directamente (como si otro celular la hubiera subido). */
  sembrar(tabla: string, fila: Record<string, unknown>): void {
    this.filas(tabla).set(String(fila.id), { ...fila, servidor_en: this.sello() });
  }

  async insertarOActualizar(tabla: string, filas: Record<string, unknown>[], _unicas?: string, opciones: { ignorarDuplicados?: boolean } = {}): Promise<void> {
    if (this.caida) throw new ErrorNube('sin_conexion', 'sin conexión');
    for (const fila of filas) {
      const clave = String(fila.id);
      const existente = this.filas(tabla).get(clave);
      if (existente && opciones.ignorarDuplicados) continue; // filas que no cambian: un reenvío se ignora
      if (existente && String(fila.actualizado_en) < String(existente.actualizado_en)) continue; // lo más viejo se ignora
      this.filas(tabla).set(clave, { ...existente, ...fila, servidor_en: this.sello() });
      this.subidas += 1;
    }
  }

  async actualizar(tabla: string, filtros: string, cambios: Record<string, unknown>): Promise<number> {
    if (this.caida) throw new ErrorNube('sin_conexion', 'sin conexión');
    const p = new URLSearchParams(filtros);
    const negocio = (p.get('negocio_id') ?? '').replace('eq.', '');
    const ids = (p.get('id') ?? '').replace(/^in\.\(/, '').replace(/\)$/, '').split(',').filter(Boolean);
    let cambiadas = 0;
    for (const id of ids) {
      const fila = this.filas(tabla).get(id);
      if (!fila || fila.negocio_id !== negocio) continue;
      if (cambios.actualizado_en && String(cambios.actualizado_en) < String(fila.actualizado_en)) continue; // lo más viejo se ignora
      this.filas(tabla).set(id, { ...fila, ...cambios, servidor_en: this.sello() });
      cambiadas += 1;
    }
    return cambiadas;
  }

  async seleccionar<Fila>(tabla: string, consulta: string): Promise<Fila[]> {
    if (this.caida) throw new ErrorNube('sin_conexion', 'sin conexión');
    const p = new URLSearchParams(consulta);
    const negocio = (p.get('negocio_id') ?? '').replace('eq.', '');
    const desde = (p.get('servidor_en') ?? '').replace('gte.', '');
    const limite = Number(p.get('limit') ?? 1000);
    return [...this.filas(tabla).values()]
      .filter((f) => f.negocio_id === negocio && (!desde || String(f.servidor_en) >= desde))
      .sort((a, b) => String(a.servidor_en).localeCompare(String(b.servidor_en)))
      .slice(0, limite)
      .map((f) => ({ ...f }) as Fila);
  }
}


// ---------------------------------------------------------------------------------------------
// Lo que hace la app al vender y anular (insertar venta, línea, kardex y caja; bajar el stock)
// ---------------------------------------------------------------------------------------------
const saldoCaja = (bd: BdNode): number => bd.consultar<{ s: number }>('SELECT saldo_resultante AS s FROM movimiento_caja ORDER BY fecha_hora DESC, id DESC LIMIT 1')[0]?.s ?? 0;
const stockDe = (bd: BdNode, nombre: string): number => uno<{ s: number }>(bd, 'SELECT stock_actual AS s FROM producto WHERE nombre = ?', [nombre]).s;
const idProducto = (bd: BdNode, nombre: string): number => uno<{ id: number }>(bd, 'SELECT id FROM producto WHERE nombre = ?', [nombre]).id;

function vender(bd: BdNode, nombreProducto: string, cantidad: number, precio: number, fecha: string, extra: { serie?: string; numero?: number } = {}): number {
  return bd.transaccion(() => {
    const productoId = idProducto(bd, nombreProducto);
    const total = cantidad * precio;
    bd.ejecutar(
      `INSERT INTO venta (fecha_hora, metodo_pago, subtotal, total, ganancia_estimada, serie, numero_comprobante) VALUES (?, 'efectivo', ?, ?, 0, ?, ?)`,
      [fecha, total, total, extra.serie ?? null, extra.numero ?? null],
    );
    const ventaId = uno<{ n: number }>(bd, 'SELECT last_insert_rowid() AS n').n;
    bd.ejecutar(
      'INSERT INTO detalle_venta (venta_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal, ganancia_linea) VALUES (?, ?, ?, ?, 1, ?, 0)',
      [ventaId, productoId, cantidad, precio, total],
    );
    const stockNuevo = stockDe(bd, nombreProducto) - cantidad;
    bd.ejecutar("UPDATE producto SET stock_actual = ?, actualizado_en = datetime('now') WHERE id = ?", [stockNuevo, productoId]);
    bd.ejecutar(
      `INSERT INTO movimiento_inventario (producto_id, tipo, cantidad, motivo, venta_id, stock_resultante, fecha_hora) VALUES (?, 'salida', ?, 'venta', ?, ?, ?)`,
      [productoId, cantidad, ventaId, stockNuevo, fecha],
    );
    bd.ejecutar(
      `INSERT INTO movimiento_caja (tipo, monto, concepto, metodo_pago, venta_id, saldo_resultante, fecha_hora) VALUES ('ingreso', ?, 'Venta', 'efectivo', ?, ?, ?)`,
      [total, ventaId, saldoCaja(bd) + total, fecha],
    );
    return ventaId;
  });
}

function anularVenta(bd: BdNode, ventaId: number, fecha: string): void {
  bd.transaccion(() => {
    const linea = uno<{ producto_id: number; cantidad: number; subtotal: number }>(bd, 'SELECT producto_id, cantidad, subtotal FROM detalle_venta WHERE venta_id = ?', [ventaId]);
    bd.ejecutar("UPDATE venta SET anulada = 1, motivo_anulacion = 'Error de cobro', fecha_anulacion = ? WHERE id = ?", [fecha, ventaId]);
    const stockNuevo = uno<{ s: number }>(bd, 'SELECT stock_actual AS s FROM producto WHERE id = ?', [linea.producto_id]).s + linea.cantidad;
    bd.ejecutar("UPDATE producto SET stock_actual = ?, actualizado_en = datetime('now') WHERE id = ?", [stockNuevo, linea.producto_id]);
    bd.ejecutar(
      `INSERT INTO movimiento_inventario (producto_id, tipo, cantidad, motivo, venta_id, stock_resultante, fecha_hora) VALUES (?, 'entrada', ?, 'anulacion', ?, ?, ?)`,
      [linea.producto_id, linea.cantidad, ventaId, stockNuevo, fecha],
    );
    bd.ejecutar(
      `INSERT INTO movimiento_caja (tipo, monto, concepto, metodo_pago, venta_id, clase, saldo_resultante, fecha_hora) VALUES ('egreso', ?, 'Anulación', 'efectivo', ?, 'anulacion', ?, ?)`,
      [linea.subtotal, ventaId, saldoCaja(bd) - linea.subtotal, fecha],
    );
  });
}


// ---------------------------------------------------------------------------------------------
// Fiados: lo que hace la app (mismas reglas que fiado.repositorio y venta.repositorio)
// ---------------------------------------------------------------------------------------------
const r2 = (n: number): number => Math.round(n * 100) / 100;
const idCliente = (bd: BdNode, nombre: string): number => uno<{ id: number }>(bd, 'SELECT id FROM cliente WHERE nombre = ?', [nombre]).id;
const saldoCliente = (bd: BdNode, nombre: string): number => uno<{ s: number }>(bd, 'SELECT saldo_pendiente AS s FROM cliente WHERE nombre = ?', [nombre]).s;

/** Estado de todas las deudas, por fecha: `saldo|estado`. Sirve para comparar dos celulares. */
function deudas(bd: BdNode): string[] {
  return bd.consultar<{ f: string; s: number; e: string }>(
    'SELECT d.fecha || \' \' || c.nombre AS f, d.saldo_pendiente AS s, d.estado AS e FROM deuda_cliente d JOIN cliente c ON c.id = d.cliente_id ORDER BY d.fecha, d.id',
  ).map((x) => `${x.f}=${x.s}|${x.e}`);
}

function venderFiado(bd: BdNode, cliente: string, nombreProducto: string, cantidad: number, precio: number, fecha: string): number {
  return bd.transaccion(() => {
    const productoId = idProducto(bd, nombreProducto);
    const clienteId = idCliente(bd, cliente);
    const total = cantidad * precio;
    bd.ejecutar(`INSERT INTO venta (fecha_hora, cliente_id, metodo_pago, subtotal, total, ganancia_estimada) VALUES (?, ?, 'fiado', ?, ?, 0)`, [fecha, clienteId, total, total]);
    const ventaId = uno<{ n: number }>(bd, 'SELECT last_insert_rowid() AS n').n;
    bd.ejecutar('INSERT INTO detalle_venta (venta_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal, ganancia_linea) VALUES (?, ?, ?, ?, 1, ?, 0)', [ventaId, productoId, cantidad, precio, total]);
    const stockNuevo = stockDe(bd, nombreProducto) - cantidad;
    bd.ejecutar("UPDATE producto SET stock_actual = ?, actualizado_en = datetime('now') WHERE id = ?", [stockNuevo, productoId]);
    bd.ejecutar(`INSERT INTO movimiento_inventario (producto_id, tipo, cantidad, motivo, venta_id, stock_resultante, fecha_hora) VALUES (?, 'salida', ?, 'venta', ?, ?, ?)`, [productoId, cantidad, ventaId, stockNuevo, fecha]);
    bd.ejecutar(`INSERT INTO deuda_cliente (cliente_id, venta_id, monto, saldo_pendiente, estado, fecha) VALUES (?, ?, ?, ?, 'pendiente', ?)`, [clienteId, ventaId, total, total, fecha]);
    bd.ejecutar('UPDATE cliente SET saldo_pendiente = ? WHERE id = ?', [saldoCliente(bd, cliente) + total, clienteId]);
    return ventaId;
  });
}

/** Un abono se reparte entre las deudas más antiguas; todas sus porciones comparten un `abono_id` del celular. */
function pagarFiado(bd: BdNode, cliente: string, monto: number, fecha: string): number {
  return bd.transaccion(() => {
    const clienteId = idCliente(bd, cliente);
    const lista = bd.consultar<{ id: number; saldo_pendiente: number }>('SELECT id, saldo_pendiente FROM deuda_cliente WHERE cliente_id = ? AND saldo_pendiente > 0 ORDER BY fecha ASC, id ASC', [clienteId]);
    const abonoId = uno<{ n: number }>(bd, 'SELECT COALESCE(MAX(abono_id), 0) + 1 AS n FROM pago_deuda').n;
    let restante = monto;
    for (const d of lista) {
      if (restante <= 0) break;
      const aplicado = r2(Math.min(restante, d.saldo_pendiente));
      const saldoDeuda = r2(d.saldo_pendiente - aplicado);
      bd.ejecutar(`INSERT INTO pago_deuda (cliente_id, deuda_id, monto, metodo_pago, fecha, abono_id) VALUES (?, ?, ?, 'efectivo', ?, ?)`, [clienteId, d.id, aplicado, fecha, abonoId]);
      bd.ejecutar('UPDATE deuda_cliente SET saldo_pendiente = ?, estado = ? WHERE id = ?', [saldoDeuda, saldoDeuda <= 0 ? 'pagada' : 'pagada_parcial', d.id]);
      restante = r2(restante - aplicado);
    }
    bd.ejecutar('UPDATE cliente SET saldo_pendiente = ?, fecha_ultimo_pago = ? WHERE id = ?', [Math.max(0, r2(saldoCliente(bd, cliente) - monto)), fecha, clienteId]);
    bd.ejecutar('UPDATE cliente SET fecha_compromiso = NULL WHERE id = ? AND saldo_pendiente <= 0', [clienteId]);
    bd.ejecutar(
      `INSERT INTO movimiento_caja (tipo, monto, concepto, metodo_pago, cliente_id, abono_id, saldo_resultante, fecha_hora) VALUES ('ingreso', ?, 'Pago de deuda', 'efectivo', ?, ?, ?, ?)`,
      [monto, clienteId, abonoId, saldoCaja(bd) + monto, fecha],
    );
    return abonoId;
  });
}

function anularPago(bd: BdNode, cliente: string, abonoId: number, fecha: string): void {
  bd.transaccion(() => {
    const clienteId = idCliente(bd, cliente);
    const filas = bd.consultar<{ id: number; deuda_id: number | null; monto: number }>('SELECT id, deuda_id, monto FROM pago_deuda WHERE cliente_id = ? AND abono_id = ? AND anulado = 0', [clienteId, abonoId]);
    let total = 0;
    for (const f of filas) {
      total = r2(total + f.monto);
      if (f.deuda_id === null) continue;
      const d = uno<{ monto: number; saldo_pendiente: number }>(bd, 'SELECT monto, saldo_pendiente FROM deuda_cliente WHERE id = ?', [f.deuda_id]);
      const nuevo = Math.min(d.monto, r2(d.saldo_pendiente + f.monto));
      bd.ejecutar('UPDATE deuda_cliente SET saldo_pendiente = ?, estado = ? WHERE id = ?', [nuevo, nuevo >= d.monto ? 'pendiente' : 'pagada_parcial', f.deuda_id]);
    }
    for (const f of filas) bd.ejecutar("UPDATE pago_deuda SET anulado = 1, motivo_anulacion = 'Error', fecha_anulacion = ? WHERE id = ?", [fecha, f.id]);
    bd.ejecutar('UPDATE cliente SET saldo_pendiente = ?, fecha_ultimo_pago = (SELECT MAX(fecha) FROM pago_deuda WHERE cliente_id = ? AND anulado = 0) WHERE id = ?', [r2(saldoCliente(bd, cliente) + total), clienteId, clienteId]);
    bd.ejecutar(`INSERT INTO movimiento_caja (tipo, monto, concepto, metodo_pago, cliente_id, clase, saldo_resultante, fecha_hora) VALUES ('egreso', ?, 'Anulación pago de deuda', 'efectivo', ?, 'anulacion', ?, ?)`, [total, clienteId, saldoCaja(bd) - total, fecha]);
    bd.ejecutar("UPDATE movimiento_caja SET pago_anulado = 1 WHERE abono_id = ? AND tipo = 'ingreso'", [abonoId]);
    bd.ejecutar(
      `INSERT INTO bitacora_anulacion_pago (cliente_id, cliente_nombre, monto, metodo_pago, fecha_pago, motivo, detalle, fecha_anulacion) VALUES (?, ?, ?, 'efectivo', ?, 'Error', 'detalle', ?)`,
      [clienteId, cliente, total, fecha, fecha],
    );
  });
}

function anularVentaFiado(bd: BdNode, ventaId: number, cliente: string, fecha: string): void {
  bd.transaccion(() => {
    const linea = uno<{ producto_id: number; cantidad: number }>(bd, 'SELECT producto_id, cantidad FROM detalle_venta WHERE venta_id = ?', [ventaId]);
    const stockNuevo = uno<{ s: number }>(bd, 'SELECT stock_actual AS s FROM producto WHERE id = ?', [linea.producto_id]).s + linea.cantidad;
    bd.ejecutar("UPDATE producto SET stock_actual = ?, actualizado_en = datetime('now') WHERE id = ?", [stockNuevo, linea.producto_id]);
    bd.ejecutar(`INSERT INTO movimiento_inventario (producto_id, tipo, cantidad, motivo, venta_id, stock_resultante, fecha_hora) VALUES (?, 'entrada', ?, 'anulacion', ?, ?, ?)`, [linea.producto_id, linea.cantidad, ventaId, stockNuevo, fecha]);
    const deuda = uno<{ id: number; saldo_pendiente: number }>(bd, 'SELECT id, saldo_pendiente FROM deuda_cliente WHERE venta_id = ?', [ventaId]);
    bd.ejecutar('UPDATE cliente SET saldo_pendiente = ? WHERE id = ?', [Math.max(0, r2(saldoCliente(bd, cliente) - deuda.saldo_pendiente)), idCliente(bd, cliente)]);
    bd.ejecutar('UPDATE cliente SET fecha_compromiso = NULL WHERE id = ? AND saldo_pendiente <= 0', [idCliente(bd, cliente)]);
    bd.ejecutar("UPDATE deuda_cliente SET saldo_pendiente = 0, estado = 'pagada' WHERE id = ?", [deuda.id]);
    bd.ejecutar("UPDATE venta SET anulada = 1, motivo_anulacion = 'Error', fecha_anulacion = ? WHERE id = ?", [fecha, ventaId]);
  });
}


// ---------------------------------------------------------------------------------------------
// Compras: lo que hace la app al comprar, modificar y anular (compra.repositorio)
// ---------------------------------------------------------------------------------------------
function comprar(bd: BdNode, proveedor: string, nombreProducto: string, cantidad: number, costo: number, fecha: string): number {
  return bd.transaccion(() => {
    const productoId = idProducto(bd, nombreProducto);
    const proveedorId = uno<{ id: number }>(bd, 'SELECT id FROM proveedor WHERE nombre = ?', [proveedor]).id;
    const total = cantidad * costo;
    bd.ejecutar(`INSERT INTO compra (fecha, proveedor_id, total, estado, metodo_pago) VALUES (?, ?, ?, 'recibida', 'efectivo')`, [fecha, proveedorId, total]);
    const compraId = uno<{ n: number }>(bd, 'SELECT last_insert_rowid() AS n').n;
    bd.ejecutar('INSERT INTO detalle_compra (compra_id, producto_id, cantidad, costo_unitario, subtotal) VALUES (?, ?, ?, ?, ?)', [compraId, productoId, cantidad, costo, total]);
    const stockNuevo = stockDe(bd, nombreProducto) + cantidad;
    bd.ejecutar('UPDATE producto SET costo = ? WHERE id = ?', [costo, productoId]);
    bd.ejecutar("UPDATE producto SET stock_actual = ?, actualizado_en = datetime('now') WHERE id = ?", [stockNuevo, productoId]);
    bd.ejecutar(`INSERT INTO movimiento_inventario (producto_id, tipo, cantidad, motivo, compra_id, stock_resultante, fecha_hora) VALUES (?, 'entrada', ?, 'compra', ?, ?, ?)`, [productoId, cantidad, compraId, stockNuevo, fecha]);
    bd.ejecutar(`INSERT INTO movimiento_caja (tipo, monto, concepto, metodo_pago, compra_id, saldo_resultante, fecha_hora) VALUES ('egreso', ?, 'Compra', 'efectivo', ?, ?, ?)`, [total, compraId, saldoCaja(bd) - total, fecha]);
    return compraId;
  });
}

/** Como la app: entran las líneas nuevas, salen las anteriores, se BORRAN las líneas viejas y la caja registra la diferencia. */
function modificarCompra(bd: BdNode, compraId: number, nombreProducto: string, cantidadNueva: number, costo: number, fecha: string): void {
  bd.transaccion(() => {
    const productoId = idProducto(bd, nombreProducto);
    const anterior = bd.consultar<{ id: number; cantidad: number }>('SELECT id, cantidad FROM detalle_compra WHERE compra_id = ?', [compraId]);
    const totalAnterior = uno<{ t: number }>(bd, 'SELECT total AS t FROM compra WHERE id = ?', [compraId]).t;
    const totalNuevo = cantidadNueva * costo;
    bd.ejecutar('INSERT INTO detalle_compra (compra_id, producto_id, cantidad, costo_unitario, subtotal) VALUES (?, ?, ?, ?, ?)', [compraId, productoId, cantidadNueva, costo, totalNuevo]);
    let stock = stockDe(bd, nombreProducto) + cantidadNueva;
    bd.ejecutar(`INSERT INTO movimiento_inventario (producto_id, tipo, cantidad, motivo, compra_id, stock_resultante, fecha_hora) VALUES (?, 'entrada', ?, 'modificacion', ?, ?, ?)`, [productoId, cantidadNueva, compraId, stock, fecha]);
    for (const linea of anterior) {
      stock -= linea.cantidad;
      bd.ejecutar(`INSERT INTO movimiento_inventario (producto_id, tipo, cantidad, motivo, compra_id, stock_resultante, fecha_hora) VALUES (?, 'salida', ?, 'modificacion', ?, ?, ?)`, [productoId, linea.cantidad, compraId, stock, fecha]);
    }
    bd.ejecutar("UPDATE producto SET stock_actual = ?, actualizado_en = datetime('now') WHERE id = ?", [stock, productoId]);
    for (const linea of anterior) bd.ejecutar('DELETE FROM detalle_compra WHERE id = ?', [linea.id]);
    const diferencia = r2(totalNuevo - totalAnterior);
    if (diferencia !== 0) {
      bd.ejecutar(
        `INSERT INTO movimiento_caja (tipo, monto, concepto, metodo_pago, compra_id, clase, saldo_resultante, fecha_hora) VALUES (?, ?, 'Ajuste de compra', 'efectivo', ?, 'ajuste', ?, ?)`,
        [diferencia > 0 ? 'egreso' : 'ingreso', Math.abs(diferencia), compraId, saldoCaja(bd) - diferencia, fecha],
      );
    }
    bd.ejecutar('UPDATE compra SET total = ?, fecha_modificacion = ? WHERE id = ?', [totalNuevo, fecha, compraId]);
  });
}

function anularCompra(bd: BdNode, compraId: number, nombreProducto: string, fecha: string): void {
  bd.transaccion(() => {
    const productoId = idProducto(bd, nombreProducto);
    const lineas = bd.consultar<{ cantidad: number }>('SELECT cantidad FROM detalle_compra WHERE compra_id = ?', [compraId]);
    const total = uno<{ t: number }>(bd, 'SELECT total AS t FROM compra WHERE id = ?', [compraId]).t;
    let stock = stockDe(bd, nombreProducto);
    for (const l of lineas) {
      stock -= l.cantidad;
      bd.ejecutar(`INSERT INTO movimiento_inventario (producto_id, tipo, cantidad, motivo, compra_id, stock_resultante, fecha_hora) VALUES (?, 'salida', ?, 'anulacion', ?, ?, ?)`, [productoId, l.cantidad, compraId, stock, fecha]);
    }
    bd.ejecutar("UPDATE producto SET stock_actual = ?, actualizado_en = datetime('now') WHERE id = ?", [stock, productoId]);
    bd.ejecutar(`INSERT INTO movimiento_caja (tipo, monto, concepto, metodo_pago, compra_id, clase, saldo_resultante, fecha_hora) VALUES ('ingreso', ?, 'Anulación de compra', 'efectivo', ?, 'anulacion', ?, ?)`, [total, compraId, saldoCaja(bd) + total, fecha]);
    bd.ejecutar("UPDATE compra SET estado = 'anulada', motivo_anulacion = 'Error de pedido', fecha_anulacion = ? WHERE id = ?", [fecha, compraId]);
  });
}

const lineasDeCompra = (bd: BdNode): string[] =>
  bd.consultar<{ f: string; c: number }>('SELECT co.fecha AS f, d.cantidad AS c FROM detalle_compra d JOIN compra co ON co.id = d.compra_id ORDER BY co.fecha, d.cantidad').map((x) => `${x.f}:${x.c}`);

function sincronizador(bd: BdNode, nube: NubeFalsa, opciones = { puedeSubir: true }, negocio = 'N1'): SincronizadorCatalogo {
  return new SincronizadorCatalogo(bd, nube, negocio, opciones);
}

async function main() {
  // ===== 1. Reglas puras
  afirmar(fechaLocalANube('2026-11-28 18:39:00') === '2026-11-28T18:39:00Z', 'Fecha del celular → ISO de la nube');
  afirmar(fechaNubeALocal('2026-11-28T18:39:00.123456+00:00') === '2026-11-28 18:39:00', 'Fecha de la nube → formato del celular (a segundos, en UTC)');
  afirmar(fechaNubeALocal('2026-11-28T13:39:00-05:00') === '2026-11-28 18:39:00', 'Una fecha con zona horaria se pasa a UTC');
  afirmar(fechaLocalANube('basura') === null && fechaNubeALocal(null) === null, 'Una fecha ilegible da null (no revienta)');
  afirmar(laNubeGana('2026-01-02 00:00:00', '2026-01-01 00:00:00') && laNubeGana('2026-01-01 00:00:00', '2026-01-01 00:00:00') && !laNubeGana('2026-01-01 00:00:00', '2026-01-02 00:00:00') && laNubeGana('2026-01-01 00:00:00', null), 'La nube gana si es más nueva o igual; el celular gana si es más nuevo');
  const defProducto = TABLAS_CATALOGO.find((d) => d.tabla === 'producto');
  if (!defProducto) throw new Error('❌ Falló: no existe la definición de producto');
  const aNube = filaLocalANube(defProducto, { uuid: 'u1', reloj: '2026-01-01 10:00:00', ref_categoria_uuid: 'cat1', nombre: 'Arroz', precio_venta: 5, costo: 3, stock_actual: 99, stock_minimo: 2, controla_stock: 1, activo: 0, creado_en: '2026-01-01 09:00:00', factor_fraccion: null }, 'N1');
  afirmar(aNube.id === 'u1' && aNube.negocio_id === 'N1' && aNube.activo === false && aNube.controla_stock === true && aNube.categoria_uuid === 'cat1' && aNube.actualizado_en === '2026-01-01T10:00:00Z', 'Producto → nube: id, negocio, booleanos, categoría y reloj bien convertidos');
  afirmar(!('stock_actual' in aNube), 'El stock NO viaja a la nube');
  const deNube = filaNubeALocal(defProducto, { id: 'u1', actualizado_en: '2026-01-01T10:00:00+00:00', nombre: 'Arroz', activo: true, categoria_uuid: 'cat1', precio_venta: '5.5' });
  afirmar(typeof deNube !== 'string' && deNube.valores.activo === 1 && deNube.valores.precio_venta === 5.5 && deNube.referencias[0]?.uuid === 'cat1' && deNube.reloj === '2026-01-01 10:00:00', 'Producto ← nube: booleano a 0/1, número, referencia y reloj');
  afirmar(typeof filaNubeALocal(defProducto, { nombre: 'x' }) === 'string', 'Una fila de la nube sin id se rechaza con un motivo');
  afirmar(textoEstadoSincronizacion('al-dia', 0, '2026-11-28 18:39:00', null).includes('18:39') && textoEstadoSincronizacion('al-dia', 3, null, null).includes('3 cambios') && textoEstadoSincronizacion('al-dia', 1, null, null).includes('1 cambio por'), 'El indicador dice la hora o cuántos cambios faltan');

  // ===== 2. Modo Local: no se anota nada
  const local = crearCelular(false);
  local.ejecutar("INSERT INTO producto (nombre, precio_venta, costo) VALUES ('Solo local', 1, 1)");
  local.ejecutar("UPDATE producto SET precio_venta = 2 WHERE nombre = 'Solo local'");
  afirmar(contarPendientes(local) === 0, 'En modo Local, crear y editar NO deja nada pendiente de subir');

  // ===== 2b. Una fila que ya trae uuid y fecha conserva los dos (igual que en la Etapa 1), en las 4 tablas
  const traidos = crearCelular(false);
  for (const tabla of ['categoria', 'producto', 'cliente', 'proveedor']) {
    const extra = tabla === 'producto' ? ', precio_venta, costo' : '';
    const extraValores = tabla === 'producto' ? ', 1, 1' : '';
    traidos.ejecutar(`INSERT INTO ${tabla} (nombre, uuid, actualizado_en${extra}) VALUES ('Traído', 'uuid-${tabla}', '2020-01-01 00:00:00'${extraValores})`);
    const fila = uno<{ uuid: string; actualizado_en: string }>(traidos, `SELECT uuid, actualizado_en FROM ${tabla} WHERE nombre = 'Traído'`);
    afirmar(fila.uuid === `uuid-${tabla}` && fila.actualizado_en === '2020-01-01 00:00:00', `${tabla}: una fila que ya trae uuid y fecha conserva los dos`);
  }
  traidos.ejecutar("INSERT INTO venta (fecha_hora, metodo_pago, subtotal, total, uuid, actualizado_en, dispositivo_id) VALUES ('2026-01-01 10:00:00', 'efectivo', 1, 1, 'uuid-venta', '2020-01-01 00:00:00', 'DISP-X')");
  traidos.ejecutar("INSERT INTO movimiento_caja (tipo, monto, concepto, saldo_resultante, uuid, actualizado_en, dispositivo_id) VALUES ('ingreso', 1, 'Prueba', 1, 'uuid-caja', '2020-01-01 00:00:00', 'DISP-X')");
  for (const tabla of ['venta', 'movimiento_caja']) {
    const fila = uno<{ uuid: string; actualizado_en: string; dispositivo_id: string }>(traidos, `SELECT uuid, actualizado_en, dispositivo_id FROM ${tabla}`);
    afirmar(fila.actualizado_en === '2020-01-01 00:00:00' && fila.dispositivo_id === 'DISP-X', `${tabla}: una fila que ya trae uuid, fecha y celular de origen conserva los tres`);
  }
  afirmar(contarPendientes(traidos) === 0, '(y, en modo Local, no deja nada pendiente)');

  // ===== 3. «Subir mis datos a la nube» desde el celular A (que ya tenía datos)
  const nube = new NubeFalsa();
  const A = crearCelular(false);
  A.ejecutar("INSERT INTO categoria (nombre) VALUES ('Abarrotes')");
  A.ejecutar("INSERT INTO producto (nombre, categoria_id, precio_venta, costo, stock_actual, stock_minimo) VALUES ('Arroz', 1, 5, 3, 10, 2), ('Azúcar', NULL, 4, 2, 8, 1)");
  A.ejecutar("INSERT INTO cliente (nombre, documento, telefono, saldo_pendiente) VALUES ('Ana Pérez', '12345678', '987654321', 50)");
  A.ejecutar("INSERT INTO proveedor (nombre, ruc) VALUES ('Distribuidora Sol', '20123456789')");
  A.ejecutar("INSERT INTO configuracion_app (clave, valor) VALUES ('modo_datos', 'nube')");
  afirmar(contarPendientes(A) === 0, 'Pasar a Nube no sube nada por sí solo (hace falta pedirlo)');
  const sA = sincronizador(A, nube);
  afirmar(!(await sA.nubeTieneDatos()), 'Antes de subir, la nube no tiene datos de este negocio');
  const subida = await sA.subirTodo();
  afirmar(subida.subidos === 7 && subida.avisos.length === 0, '«Subir mis datos» sube las 5 filas del catálogo y 2 movimientos de «inventario inicial» (uno por producto con stock)');
  afirmar(nube.filas('producto').size === 2 && nube.filas('categoria').size === 1 && nube.filas('cliente').size === 1 && nube.filas('proveedor').size === 1, 'La nube quedó con las filas de las 4 tablas');
  const arrozNube = [...nube.filas('producto').values()].find((f) => f.nombre === 'Arroz');
  const catUuid = uno<{ uuid: string }>(A, 'SELECT uuid FROM categoria').uuid;
  afirmar(arrozNube?.categoria_uuid === catUuid && !('stock_actual' in (arrozNube ?? {})), 'El producto en la nube apunta a su categoría por uuid y no lleva stock');
  const anaNube = [...nube.filas('cliente').values()][0];
  afirmar(anaNube !== undefined && !('saldo_pendiente' in anaNube) && anaNube.documento === '12345678', 'El cliente en la nube no lleva saldo');
  afirmar(contarPendientes(A) === 0, 'Tras subir, nada queda pendiente');
  afirmar(await sA.nubeTieneDatos(), 'Ahora la nube sí tiene datos (para avisar de duplicados si otro celular quisiera subir)');

  // ===== 4. Celular B nuevo: baja todo, sin eco
  const B = crearCelular();
  const sB = sincronizador(B, nube);
  const bajada = await sB.sincronizar();
  afirmar(bajada.bajados >= 7 && bajada.subidos === 0 && bajada.avisos.length === 0, 'El celular B baja el catálogo y el inventario inicial sin errores y no sube nada');
  afirmar(cuantos(B, 'SELECT COUNT(*) AS n FROM producto') === 2 && cuantos(B, 'SELECT COUNT(*) AS n FROM cliente') === 1, 'B tiene los mismos productos y clientes');
  const arrozB = uno<{ uuid: string; categoria_id: number; stock_actual: number; precio_venta: number }>(B, "SELECT p.uuid, p.categoria_id, p.stock_actual, p.precio_venta FROM producto p WHERE p.nombre = 'Arroz'");
  afirmar(arrozB.uuid === arrozNube?.id && arrozB.stock_actual === 10 && arrozB.precio_venta === 5, 'El producto de B tiene el mismo uuid y precio, y el mismo stock que tenía A al subir (10)');
  afirmar(uno<{ uuid: string }>(B, 'SELECT uuid FROM categoria WHERE id = ?', [arrozB.categoria_id]).uuid === catUuid, 'En B, el producto apunta a la categoría correcta (con el id numérico de B)');
  afirmar(uno<{ saldo_pendiente: number }>(B, 'SELECT saldo_pendiente FROM cliente').saldo_pendiente === 0, 'El saldo de fiados del cliente NO se copió');
  afirmar(contarPendientes(B) === 0, 'Lo que bajó NO queda pendiente de subir (sin vaivén)');
  const subidasAntes = nube.subidas;
  await sB.sincronizar();
  await sA.sincronizar();
  await sA.sincronizar();
  afirmar(nube.subidas === subidasAntes && contarPendientes(A) === 0 && contarPendientes(B) === 0, 'Sincronizar varias veces seguidas no genera subidas nuevas (no hay vaivén entre celulares)');

  // ===== 5. Un cambio de B llega a A
  B.ejecutar("UPDATE producto SET precio_venta = 9 WHERE nombre = 'Arroz'");
  afirmar(contarPendientes(B) === 1, 'Editar el precio en B deja 1 cambio pendiente');
  const subB = await sB.sincronizar();
  // Sube el producto y también su categoría (para que la nube siempre la tenga): 2 filas.
  afirmar(subB.subidos === 2 && contarPendientes(B) === 0 && nube.filas('producto').size === 2, 'B sube ese cambio (el producto y su categoría) y queda sin pendientes');
  await sA.sincronizar();
  afirmar(uno<{ precio_venta: number }>(A, "SELECT precio_venta FROM producto WHERE nombre = 'Arroz'").precio_venta === 9 && contarPendientes(A) === 0, 'A recibe el nuevo precio y no lo vuelve a subir');

  // ===== 6. Vender o fiar NO se sincroniza (Etapa 4)
  A.ejecutar("UPDATE producto SET stock_actual = 3, actualizado_en = datetime('now') WHERE nombre = 'Arroz'");
  A.ejecutar("UPDATE cliente SET saldo_pendiente = 80, fecha_ultimo_pago = '2026-12-01 10:00:00' WHERE nombre = 'Ana Pérez'");
  afirmar(contarPendientes(A) === 0, 'Cambiar solo el stock o el saldo del cliente NO deja nada pendiente (viajan por sus movimientos y pagos)');
  A.ejecutar("UPDATE cliente SET fecha_compromiso = '2026-12-31' WHERE nombre = 'Ana Pérez'");
  afirmar(contarPendientes(A) === 1, 'Cambiar la fecha de compromiso de un cliente SÍ se anota (la cobranza se comparte)');
  await sA.sincronizar();
  afirmar(contarPendientes(A) === 0, '(y sube sin dejar nada pendiente)');
  await sA.sincronizar();
  await sB.sincronizar();
  afirmar(uno<{ stock_actual: number }>(B, "SELECT stock_actual FROM producto WHERE nombre = 'Arroz'").stock_actual === 10, 'Un cambio de stock SIN movimiento no viaja (el stock solo se comparte con los movimientos del kardex)');
  afirmar(uno<{ precio_venta: number }>(B, "SELECT precio_venta FROM producto WHERE nombre = 'Arroz'").precio_venta === 9, 'Y el precio de B no se pierde por esa venta');

  // ===== 7. Conflictos: gana el último (relojes fijados a mano en el FUTURO para no chocar con la fecha real)
  A.ejecutar("UPDATE cliente SET telefono = '111111111' WHERE nombre = 'Ana Pérez'");
  B.ejecutar("UPDATE cliente SET telefono = '222222222' WHERE nombre = 'Ana Pérez'");
  A.ejecutar("UPDATE cliente SET catalogo_en = '2030-03-01 10:00:00'"); // A editó antes
  B.ejecutar("UPDATE cliente SET catalogo_en = '2030-03-02 10:00:00'"); // B editó después
  await sB.sincronizar();
  await sA.sincronizar(); // A sube lo suyo (más viejo, la nube lo ignora) y baja lo de B
  afirmar(uno<{ telefono: string }>(A, 'SELECT telefono FROM cliente').telefono === '222222222', 'Conflicto: gana la edición más nueva (la de B) también en A');
  afirmar([...nube.filas('cliente').values()][0]?.telefono === '222222222', 'La nube conserva la edición más nueva');
  afirmar(contarPendientes(A) === 0, 'A no queda con cambios pendientes tras perder el conflicto');

  A.ejecutar("UPDATE cliente SET telefono = '333333333' WHERE nombre = 'Ana Pérez'");
  B.ejecutar("UPDATE cliente SET telefono = '444444444' WHERE nombre = 'Ana Pérez'");
  A.ejecutar("UPDATE cliente SET catalogo_en = '2030-04-02 10:00:00'");
  B.ejecutar("UPDATE cliente SET catalogo_en = '2030-04-01 10:00:00'");
  await sB.sincronizar();
  await sA.sincronizar();
  await sB.sincronizar();
  afirmar(uno<{ telefono: string }>(B, 'SELECT telefono FROM cliente').telefono === '333333333' && uno<{ telefono: string }>(A, 'SELECT telefono FROM cliente').telefono === '333333333', 'Conflicto inverso: gana la de A (más nueva) y B termina igual');

  A.ejecutar("UPDATE cliente SET telefono = '555555555' WHERE nombre = 'Ana Pérez'");
  B.ejecutar("UPDATE cliente SET telefono = '666666666' WHERE nombre = 'Ana Pérez'");
  A.ejecutar("UPDATE cliente SET catalogo_en = '2030-05-05 05:05:05'");
  B.ejecutar("UPDATE cliente SET catalogo_en = '2030-05-05 05:05:05'");
  await sA.sincronizar();
  await sB.sincronizar();
  await sA.sincronizar();
  afirmar(uno<{ telefono: string }>(A, 'SELECT telefono FROM cliente').telefono === '666666666' && uno<{ telefono: string }>(B, 'SELECT telefono FROM cliente').telefono === '666666666', 'Empate exacto: gana el que llegó último a la nube y los dos celulares terminan iguales');
  afirmar(contarPendientes(A) === 0 && contarPendientes(B) === 0, 'Tras el empate nadie queda con pendientes (no hay vaivén)');

  // ===== 8. La categoría de un producto siempre sube con él
  const C = crearCelular(false);
  C.ejecutar("INSERT INTO categoria (nombre) VALUES ('Bebidas')");
  C.ejecutar("INSERT INTO producto (nombre, categoria_id, precio_venta, costo) VALUES ('Gaseosa', 1, 3, 2)");
  C.ejecutar("INSERT INTO configuracion_app (clave, valor) VALUES ('modo_datos', 'nube')");
  C.ejecutar("UPDATE producto SET precio_venta = 3.5 WHERE nombre = 'Gaseosa'");
  await sincronizador(C, nube).sincronizar();
  const gaseosa = [...nube.filas('producto').values()].find((f) => f.nombre === 'Gaseosa');
  afirmar(gaseosa !== undefined && nube.filas('categoria').has(String(gaseosa.categoria_uuid)), 'Al subir un producto editado, su categoría también sube aunque no se haya tocado');

  // ===== 9. Una fila que no se puede aplicar avisa y no detiene lo demás
  const D = crearCelular();
  D.ejecutar("INSERT INTO cliente (nombre, documento) VALUES ('Repetido local', '99999999')");
  nube.sembrar('cliente', { negocio_id: 'N2', id: 'c-otro', nombre: 'Mismo documento', documento: '99999999', activo: true, actualizado_en: '2026-06-01T00:00:00Z' });
  nube.sembrar('cliente', { negocio_id: 'N2', id: 'c-ok', nombre: 'Cliente bueno', documento: '11111111', activo: true, actualizado_en: '2026-06-01T00:00:00Z' });
  const rD = await sincronizador(D, nube, { puedeSubir: false }, 'N2').sincronizar();
  afirmar(rD.avisos.length === 1 && rD.avisos[0]?.includes('Mismo documento') === true, 'Un cliente con un documento que ya existe aquí se avisa (sin detener nada)');
  afirmar(cuantos(D, "SELECT COUNT(*) AS n FROM cliente WHERE nombre = 'Cliente bueno'") === 1, 'Las demás filas sí se aplican');
  afirmar(cuantos(D, `SELECT COUNT(*) AS n FROM configuracion_app WHERE clave = 'sync_aplicando'`) === 0, 'La bandera «aplicando» no queda puesta');

  // ===== 10. Multi-celular vencido: se baja, no se sube
  const E = crearCelular();
  const sE = sincronizador(E, nube);
  await sE.sincronizar();
  E.ejecutar("UPDATE producto SET precio_venta = 77 WHERE nombre = 'Azúcar'");
  const rE = await sincronizador(E, nube, { puedeSubir: false }).sincronizar();
  afirmar(rE.subidos === 0 && contarPendientes(E) === 1, 'Sin multi-celular vigente no se sube y el cambio queda esperando');
  const rE2 = await sE.sincronizar();
  afirmar(rE2.subidos >= 1 && contarPendientes(E) === 0, 'Al renovar el multi-celular, el cambio pendiente sube');

  // ===== 11. Sin internet: nada se pierde y se reintenta
  E.ejecutar("UPDATE producto SET precio_venta = 78 WHERE nombre = 'Azúcar'");
  nube.caida = true;
  let falloRed: ErrorNube | null = null;
  try {
    await sE.sincronizar();
  } catch (error) {
    falloRed = error instanceof ErrorNube ? error : null;
  }
  afirmar(falloRed?.codigo === 'sin_conexion' && contarPendientes(E) === 1, 'Sin internet: error de conexión y el cambio sigue pendiente');
  nube.caida = false;
  await sE.sincronizar();
  afirmar(contarPendientes(E) === 0 && [...nube.filas('producto').values()].some((f) => f.nombre === 'Azúcar' && f.precio_venta === 78), 'Al volver el internet, el cambio sube');

  // ===== 12. Cambiar de negocio reinicia los cursores
  afirmar(cuantos(A, `SELECT COUNT(*) AS n FROM configuracion_app WHERE clave LIKE '${PREFIJO_CURSOR}%'`) > 0, '(antes) A guarda sus cursores de sincronización');
  await sincronizador(A, nube, { puedeSubir: false }, 'N-OTRO').sincronizar();
  afirmar(uno<{ valor: string }>(A, 'SELECT valor FROM configuracion_app WHERE clave = ?', [CLAVE_SYNC_NEGOCIO]).valor === 'N-OTRO' && cuantos(A, `SELECT COUNT(*) AS n FROM configuracion_app WHERE clave LIKE '${PREFIJO_CURSOR}%'`) === 0, 'Si la base pasa a otro negocio, los cursores se reinician (se baja todo de nuevo)');

  // ===== 13. Muchas filas: varias páginas
  const G = crearCelular();
  for (let i = 0; i < 1200; i += 1) {
    nube.sembrar('producto', { negocio_id: 'N3', id: `p-${String(i).padStart(5, '0')}`, nombre: `Producto ${i}`, precio_venta: 1, costo: 1, activo: true, actualizado_en: '2026-07-01T00:00:00Z' });
  }
  const rG = await sincronizador(G, nube, { puedeSubir: false }, 'N3').sincronizar();
  afirmar(cuantos(G, 'SELECT COUNT(*) AS n FROM producto') === 1200 && rG.avisos.length === 0, '1200 productos se bajan completos en varias páginas, sin repetidos ni faltantes');
  const rG2 = await sincronizador(G, nube, { puedeSubir: false }, 'N3').sincronizar();
  afirmar(cuantos(G, 'SELECT COUNT(*) AS n FROM producto') === 1200 && rG2.bajados <= 1 && contarPendientes(G) === 0, 'Una segunda sincronización no baja casi nada (usa el cursor)');


  // ================================================================================================
  // ETAPA 4a — ventas, kardex y caja (caja única)
  // ================================================================================================
  const nube4 = new NubeFalsa();
  const N4 = 'N4';

  // ===== 14. El celular A ya vendía en modo Local; «Subir mis datos» sube TODO
  const A4 = crearCelular(false, 'DISP-A');
  A4.ejecutar("INSERT INTO producto (nombre, precio_venta, costo, stock_actual) VALUES ('Arroz', 5, 3, 20), ('Azúcar', 4, 2, 8)");
  vender(A4, 'Arroz', 3, 5, '2026-11-01 09:00:00');
  vender(A4, 'Azúcar', 2, 4, '2026-11-01 10:00:00');
  A4.ejecutar("UPDATE venta SET dispositivo_id = NULL"); // como las ventas de antes de existir esta función
  A4.ejecutar("UPDATE movimiento_caja SET dispositivo_id = NULL");
  afirmar(saldoCaja(A4) === 23 && stockDe(A4, 'Arroz') === 17 && stockDe(A4, 'Azúcar') === 6, 'Partida: A vendió en modo Local (caja 23, stock Arroz 17 y Azúcar 6)');
  afirmar(contarPendientes(A4) === 0, 'Vender en modo Local no deja nada pendiente');
  A4.ejecutar("INSERT INTO configuracion_app (clave, valor) VALUES ('modo_datos', 'nube')");
  const sA4 = sincronizador(A4, nube4, { puedeSubir: true, dispositivoId: 'DISP-A' } as never, N4);
  const sub4 = await sA4.subirTodo();
  const ajustes = A4.consultar<{ cantidad: number }>(`SELECT cantidad FROM movimiento_inventario WHERE motivo = ? ORDER BY cantidad`, [MOTIVO_INVENTARIO_INICIAL]).map((f) => f.cantidad);
  afirmar(ajustes.join(',') === '8,20', '«Subir mis datos» deja el stock con el que nació cada producto como «inventario inicial» (Arroz 20, Azúcar 8)');
  afirmar(stockDe(A4, 'Arroz') === 17, '…y el stock de A no cambia por eso');
  afirmar(nube4.filas('venta').size === 2 && nube4.filas('detalle_venta').size === 2 && nube4.filas('movimiento_inventario').size === 4 && nube4.filas('movimiento_caja').size === 2, 'La nube recibe las 2 ventas, 2 líneas, 4 movimientos de kardex y 2 de caja');
  afirmar([...nube4.filas('venta').values()].every((f) => f.dispositivo_id === 'DISP-A'), 'Las ventas viejas, que no tenían celular de origen, se suben marcadas con el celular de A');
  afirmar(sub4.subidos >= 12 && contarPendientes(A4) === 0, 'Tras subir, nada queda pendiente');
  await sA4.subirTodo();
  afirmar(A4.consultar(`SELECT 1 FROM movimiento_inventario WHERE motivo = ?`, [MOTIVO_INVENTARIO_INICIAL]).length === 2, 'Subir todo otra vez NO repite el inventario inicial');

  // ===== 15. Un celular nuevo B recibe todo y queda con el mismo stock y la misma caja
  const B4 = crearCelular(true, 'DISP-B');
  const sB4 = sincronizador(B4, nube4, { puedeSubir: true, dispositivoId: 'DISP-B' } as never, N4);
  const baja4 = await sB4.sincronizar();
  afirmar(baja4.avisos.length === 0 && cuantos(B4, 'SELECT COUNT(*) AS n FROM venta') === 2 && cuantos(B4, 'SELECT COUNT(*) AS n FROM detalle_venta') === 2, 'B baja las 2 ventas con sus líneas, sin avisos');
  afirmar(stockDe(B4, 'Arroz') === 17 && stockDe(B4, 'Azúcar') === 6, 'B queda con el MISMO stock que A (inventario inicial + ventas)');
  afirmar(saldoCaja(B4) === 23, 'B queda con el MISMO saldo de caja que A');
  const lineaB = uno<{ pu: string; fecha: string; vu: string }>(
    B4,
    `SELECT p.uuid AS pu, v.fecha_hora AS fecha, v.uuid AS vu FROM detalle_venta d JOIN producto p ON p.id = d.producto_id JOIN venta v ON v.id = d.venta_id WHERE p.nombre = 'Arroz'`,
  );
  const arrozA = uno<{ uuid: string }>(A4, "SELECT uuid FROM producto WHERE nombre = 'Arroz'").uuid;
  afirmar(lineaB.pu === arrozA && lineaB.fecha === '2026-11-01 09:00:00' && lineaB.vu.length > 10, 'En B la línea de Arroz apunta al mismo producto (mismo uuid que en A) y a su venta correcta');
  afirmar(contarPendientes(B4) === 0 && uno<{ n: number }>(B4, 'SELECT COUNT(*) AS n FROM movimiento_inventario').n === 4, 'Lo que bajó no queda pendiente de subir');
  const subidas4 = nube4.subidas;
  await sB4.sincronizar();
  await sA4.sincronizar();
  await sB4.sincronizar();
  afirmar(nube4.subidas === subidas4 && stockDe(B4, 'Arroz') === 17 && stockDe(A4, 'Arroz') === 17, 'Sincronizar varias veces NO aplica los movimientos dos veces ni sube nada de nuevo');

  // ===== 16. Los dos celulares venden al mismo tiempo (uno de ellos con hora anterior)
  vender(B4, 'Arroz', 4, 5, '2026-11-02 08:00:00', { serie: 'B002', numero: 1 });
  vender(A4, 'Azúcar', 1, 4, '2026-11-02 07:30:00', { serie: 'B001', numero: 1 });
  afirmar(uno<{ d: string }>(B4, "SELECT dispositivo_id AS d FROM venta WHERE serie = 'B002'").d === 'DISP-B', 'Una venta nueva queda marcada con el celular que la hizo');
  afirmar(contarPendientes(B4) === 4 && contarPendientes(A4) === 4, 'Cada venta nueva deja 4 filas pendientes (venta, línea, kardex y caja)');
  await sB4.sincronizar();
  await sA4.sincronizar();
  await sB4.sincronizar();
  afirmar(stockDe(A4, 'Arroz') === 13 && stockDe(B4, 'Arroz') === 13 && stockDe(A4, 'Azúcar') === 5 && stockDe(B4, 'Azúcar') === 5, 'Ventas simultáneas: el stock queda igual y correcto en los dos celulares (Arroz 13, Azúcar 5)');
  afirmar(saldoCaja(A4) === 47 && saldoCaja(B4) === 47, 'Ventas simultáneas: la caja única queda igual en los dos (47) aunque una venta tenga hora anterior');
  const saldosB = B4.consultar<{ saldo_resultante: number }>('SELECT saldo_resultante FROM movimiento_caja ORDER BY fecha_hora, id').map((f) => f.saldo_resultante);
  afirmar(saldosB.join(',') === '15,23,27,47', 'El saldo acumulado de la caja se recalcula en orden de fecha');
  afirmar(contarPendientes(A4) === 0 && contarPendientes(B4) === 0 && cuantos(A4, 'SELECT COUNT(*) AS n FROM venta') === 4 && cuantos(B4, 'SELECT COUNT(*) AS n FROM venta') === 4, 'Los dos celulares ven las 4 ventas y no quedan pendientes');

  // ===== 17. Anular una venta ajena: llega al celular que la hizo
  const ventaDeA = uno<{ id: number }>(B4, "SELECT id FROM venta WHERE fecha_hora = '2026-11-01 09:00:00'").id;
  anularVenta(B4, ventaDeA, '2026-11-03 09:00:00');
  await sB4.sincronizar();
  await sA4.sincronizar();
  afirmar(uno<{ anulada: number; motivo_anulacion: string }>(A4, "SELECT anulada, motivo_anulacion FROM venta WHERE fecha_hora = '2026-11-01 09:00:00'").anulada === 1, 'La anulación hecha en B llega a A (la venta queda anulada)');
  afirmar(stockDe(A4, 'Arroz') === 16 && stockDe(B4, 'Arroz') === 16, 'El stock devuelto por la anulación queda igual en los dos (16)');
  afirmar(saldoCaja(A4) === 32 && saldoCaja(B4) === 32, 'El egreso de caja por la anulación queda igual en los dos (32)');
  afirmar(contarPendientes(A4) === 0 && contarPendientes(B4) === 0, 'Tras la anulación nadie queda con pendientes (no hay vaivén)');

  // ===== 18. Filas que esperan a lo que les falta (una línea cuya venta aún no llega)
  const F4 = crearCelular(true, 'DISP-F');
  const productoArroz = [...nube4.filas('producto').values()].find((f) => f.nombre === 'Arroz');
  const ventaExistente = [...nube4.filas('venta').values()][0];
  nube4.sembrar('detalle_venta', { negocio_id: N4, id: 'linea-huerfana', venta_uuid: 'venta-que-aun-no-llega', producto_uuid: productoArroz?.id, cantidad: 1, precio_unitario: 1, costo_unitario: 1, subtotal: 1, ganancia_linea: 0, actualizado_en: '2026-11-04T00:00:00Z' });
  nube4.sembrar('detalle_venta', { negocio_id: N4, id: 'linea-buena', venta_uuid: ventaExistente?.id, producto_uuid: productoArroz?.id, cantidad: 1, precio_unitario: 1, costo_unitario: 1, subtotal: 1, ganancia_linea: 0, actualizado_en: '2026-11-04T00:00:01Z' });
  const sF4 = sincronizador(F4, nube4, { puedeSubir: false }, N4);
  const rF1 = await sF4.sincronizar();
  afirmar(rF1.avisos.some((a) => a.includes('esperando')) && cuantos(F4, "SELECT COUNT(*) AS n FROM detalle_venta") === 4, 'Una línea cuya venta no ha llegado ESPERA (aviso) y no se pierde; lo anterior sí se aplica');
  afirmar(cuantos(F4, "SELECT COUNT(*) AS n FROM detalle_venta WHERE uuid = 'linea-buena'") === 0, 'Lo que viene detrás de la fila en espera también espera, para no perder el orden');
  nube4.sembrar('venta', { negocio_id: N4, id: 'venta-que-aun-no-llega', fecha_hora: '2026-11-04 10:00:00', metodo_pago: 'efectivo', subtotal: 1, total: 1, anulada: false, actualizado_en: '2026-11-04T00:00:00Z' });
  await sF4.sincronizar();
  afirmar(cuantos(F4, "SELECT COUNT(*) AS n FROM detalle_venta WHERE uuid IN ('linea-huerfana', 'linea-buena')") === 2, 'Cuando llega la venta que faltaba, la línea en espera y las siguientes se aplican');

  const G4 = crearCelular(true, 'DISP-G');
  nube4.sembrar('detalle_venta', { negocio_id: N4, id: 'linea-sin-futuro', venta_uuid: 'nunca-llegara', producto_uuid: productoArroz?.id, cantidad: 1, precio_unitario: 1, costo_unitario: 1, subtotal: 1, ganancia_linea: 0, actualizado_en: '2026-11-05T00:00:00Z' });
  nube4.sembrar('detalle_venta', { negocio_id: N4, id: 'linea-despues', venta_uuid: ventaExistente?.id, producto_uuid: productoArroz?.id, cantidad: 1, precio_unitario: 1, costo_unitario: 1, subtotal: 1, ganancia_linea: 0, actualizado_en: '2026-11-05T00:00:01Z' });
  const sG4 = sincronizador(G4, nube4, { puedeSubir: false }, N4);
  for (let i = 0; i <= MAX_CICLOS_DIFERIDA + 1; i += 1) await sG4.sincronizar();
  afirmar(cuantos(G4, "SELECT COUNT(*) AS n FROM detalle_venta WHERE uuid = 'linea-despues'") === 1 && cuantos(G4, "SELECT COUNT(*) AS n FROM detalle_venta WHERE uuid = 'linea-sin-futuro'") === 0, `Si lo que falta nunca llega, tras ${MAX_CICLOS_DIFERIDA} vueltas se omite esa fila y la sincronización sigue`);

  // ===== 19. Reserva de series de comprobantes
  const reservas = new Map<string, string>();
  let llamadasRpc = 0;
  const nubeSeries: NubeRpc = {
    async rpc<T>(_nombre: string, args: Record<string, unknown>): Promise<T> {
      llamadasRpc += 1;
      const clave = `${args.p_negocio}|${args.p_tipo}|${String(args.p_serie).toUpperCase()}`;
      if (!reservas.has(clave)) reservas.set(clave, String(args.p_dispositivo));
      return { ok: reservas.get(clave) === args.p_dispositivo } as T;
    },
  };
  const cel1 = crearCelular(true, 'DISP-1');
  const cel2 = crearCelular(true, 'DISP-2');
  for (const c of [cel1, cel2]) c.ejecutar("INSERT INTO serie_comprobante (tipo, serie, digitos_numero, siguiente_numero, activo, es_predeterminada) VALUES ('boleta', 'B001', 8, 1, 1, 1)");
  const av1 = await reservarSeriesLocales(cel1, nubeSeries, 'N-S', 'DISP-1');
  afirmar(av1.length === 0 && cel1.consultar('SELECT 1 FROM configuracion_app WHERE clave = ?', [claveReservaSerie('boleta', 'b001')]).length === 1, 'El primer celular reserva B001 y queda anotado');
  const av2 = await reservarSeriesLocales(cel2, nubeSeries, 'N-S', 'DISP-2');
  afirmar(av2.length === 1 && av2[0]?.includes('B001') === true && cel2.consultar('SELECT 1 FROM configuracion_app WHERE clave = ?', [claveConflictoSerie('boleta', 'B001')]).length === 1, 'El segundo celular NO puede reservar B001: recibe un aviso y queda en conflicto');
  const antes = llamadasRpc;
  const av2b = await reservarSeriesLocales(cel2, nubeSeries, 'N-S', 'DISP-2');
  afirmar(av2b.length === 1 && llamadasRpc === antes, 'El aviso sigue apareciendo sin volver a molestar a la nube');
  await reservarSeriesLocales(cel1, nubeSeries, 'N-S', 'DISP-1');
  afirmar(llamadasRpc === antes, 'Una serie ya reservada no se vuelve a pedir');
  cel2.ejecutar("UPDATE serie_comprobante SET serie = 'B002'");
  const av2c = await reservarSeriesLocales(cel2, nubeSeries, 'N-S', 'DISP-2');
  afirmar(av2c.length === 0 && cel2.consultar('SELECT 1 FROM configuracion_app WHERE clave = ?', [claveReservaSerie('boleta', 'B002')]).length === 1, 'Al cambiar la serie a B002, el segundo celular la reserva sin problema');

  const config = (mapa: Record<string, string>): ConfiguracionRepositorio =>
    ({ obtenerValor: (clave: string) => mapa[clave] ?? null, establecerValor: () => undefined, eliminar: () => undefined }) as unknown as ConfiguracionRepositorio;
  afirmar(errorSiSerieNoReservada(config({}), 'boleta', 'B001') === null, 'En modo Local siempre se puede emitir con cualquier serie');
  afirmar(errorSiSerieNoReservada(config({ modo_datos: 'nube' }), 'boleta', 'B001')?.includes('no está reservada') === true, 'En modo Nube NO se emite con una serie sin reservar');
  afirmar(errorSiSerieNoReservada(config({ modo_datos: 'nube', [claveReservaSerie('boleta', 'B001')]: '1' }), 'boleta', 'b001') === null, 'En modo Nube SÍ se emite con una serie ya reservada (aunque se escriba en minúsculas)');
  afirmar(errorSiSerieNoReservada(config({ modo_datos: 'nube', [claveConflictoSerie('boleta', 'B001')]: '1' }), 'boleta', 'B001') !== null, 'Una serie en conflicto tampoco se puede usar');


  // ================================================================================================
  // ETAPA 4b — fiados (deudas, pagos, anulaciones, saldos de clientes)
  // ================================================================================================
  const nube6 = new NubeFalsa();
  const N6 = 'N6';

  // ===== 21. El celular A ya llevaba fiados en modo Local (incluida una deuda de datos antiguos)
  const A6 = crearCelular(false, 'DISP-A');
  A6.ejecutar("INSERT INTO producto (nombre, precio_venta, costo, stock_actual) VALUES ('Arroz', 5, 3, 50)");
  A6.ejecutar("INSERT INTO cliente (nombre, documento) VALUES ('Ana', '11111111'), ('Luis', '22222222')");
  const v1 = venderFiado(A6, 'Ana', 'Arroz', 4, 5, '2026-11-01 09:00:00'); // deuda 20
  const v2 = venderFiado(A6, 'Ana', 'Arroz', 2, 5, '2026-11-02 09:00:00'); // deuda 10
  const abonoAna = pagarFiado(A6, 'Ana', 25, '2026-11-03 09:00:00'); // 20 a la primera + 5 a la segunda
  A6.ejecutar("UPDATE cliente SET fecha_compromiso = '2026-12-15' WHERE nombre = 'Ana'");
  venderFiado(A6, 'Luis', 'Arroz', 20, 5, '2026-11-04 09:00:00'); // deuda 100
  // Dato antiguo: la deuda de Luis se redujo en 40 sin que conste en ningún pago (reconciliación vieja)
  A6.ejecutar("UPDATE deuda_cliente SET saldo_pendiente = 60, estado = 'pagada_parcial' WHERE monto = 100");
  A6.ejecutar("UPDATE cliente SET saldo_pendiente = 60 WHERE nombre = 'Luis'");
  const v4 = venderFiado(A6, 'Luis', 'Arroz', 6, 5, '2026-11-05 09:00:00'); // deuda 30...
  anularVentaFiado(A6, v4, 'Luis', '2026-11-05 10:00:00'); // ...que se anula: queda en 0
  void v1;
  void v2;
  afirmar(saldoCliente(A6, 'Ana') === 5 && saldoCliente(A6, 'Luis') === 60, 'Partida: Ana debe 5 y Luis debe 60 (con una deuda antigua reducida sin pagos)');
  afirmar(contarPendientes(A6) === 0, 'Los fiados en modo Local no dejan nada pendiente');
  const saldosAntes = JSON.stringify([deudas(A6), saldoCliente(A6, 'Ana'), saldoCliente(A6, 'Luis')]);
  A6.ejecutar("INSERT INTO configuracion_app (clave, valor) VALUES ('modo_datos', 'nube')");
  const sA6 = sincronizador(A6, nube6, { puedeSubir: true, dispositivoId: 'DISP-A' } as never, N6);
  await sA6.subirTodo();
  const filasDeuda = [...nube6.filas('deuda_cliente').values()];
  afirmar(filasDeuda.length === 4 && filasDeuda.some((f) => f.monto === 100 && f.ajuste_base === 40), 'La deuda antigua sube con su «ajuste base» (40): lo reducido sin constar en pagos');
  afirmar(filasDeuda.filter((f) => f.ajuste_base === 0).length === 3, 'Las deudas normales (y la de la venta anulada) suben con ajuste 0');
  const pagosNube = [...nube6.filas('pago_deuda').values()];
  afirmar(pagosNube.length === 2 && pagosNube[0]?.abono_uuid !== null && pagosNube[0]?.abono_uuid === pagosNube[1]?.abono_uuid, 'Las dos porciones del abono suben con el MISMO identificador de abono');
  const cobroNube = [...nube6.filas('movimiento_caja').values()].find((f) => f.concepto === 'Pago de deuda');
  afirmar(cobroNube?.abono_uuid === pagosNube[0]?.abono_uuid, 'El cobro en caja apunta al mismo abono');
  afirmar([...nube6.filas('cliente').values()].find((f) => f.nombre === 'Ana')?.fecha_compromiso === '2026-12-15', 'La fecha de compromiso del cliente sube con el cliente');
  const sinSaldoNube = [...nube6.filas('cliente').values()].every((f) => !('saldo_pendiente' in f));
  afirmar(sinSaldoNube && filasDeuda.every((f) => !('saldo_pendiente' in f) && !('estado' in f)), 'Los saldos NO viajan a la nube (ni de clientes ni de deudas)');
  await sA6.sincronizar();
  await sA6.sincronizar();
  afirmar(JSON.stringify([deudas(A6), saldoCliente(A6, 'Ana'), saldoCliente(A6, 'Luis')]) === saldosAntes, 'Al volver a bajar lo suyo, A NO cambia ni un saldo (ni siquiera los de datos antiguos)');
  afirmar(contarPendientes(A6) === 0, 'Tras subir, nada queda pendiente');

  // ===== 22. Un celular nuevo B recibe las mismas deudas, los mismos saldos y los abonos agrupados
  const B6 = crearCelular(true, 'DISP-B');
  const sB6 = sincronizador(B6, nube6, { puedeSubir: true, dispositivoId: 'DISP-B' } as never, N6);
  const baja6 = await sB6.sincronizar();
  afirmar(baja6.avisos.length === 0, 'B baja los fiados sin avisos');
  afirmar(JSON.stringify(deudas(B6)) === JSON.stringify(deudas(A6)), 'B queda con las MISMAS deudas, saldos y estados que A (incluida la antigua y la de la venta anulada)');
  afirmar(saldoCliente(B6, 'Ana') === 5 && saldoCliente(B6, 'Luis') === 60, 'B ve que Ana debe 5 y Luis debe 60');
  afirmar(uno<{ c: string; u: string }>(B6, "SELECT fecha_compromiso AS c, fecha_ultimo_pago AS u FROM cliente WHERE nombre = 'Ana'").c === '2026-12-15', 'B ve la fecha de compromiso de Ana');
  afirmar(uno<{ u: string }>(B6, "SELECT fecha_ultimo_pago AS u FROM cliente WHERE nombre = 'Ana'").u === '2026-11-03 09:00:00', 'B ve la fecha del último pago de Ana');
  const abonosB = B6.consultar<{ abono_id: number }>('SELECT DISTINCT abono_id FROM pago_deuda').map((f) => f.abono_id);
  const cajaAbonoB = uno<{ abono_id: number }>(B6, "SELECT abono_id FROM movimiento_caja WHERE concepto = 'Pago de deuda'").abono_id;
  afirmar(abonosB.length === 1 && abonosB[0] === cajaAbonoB, 'En B las porciones del abono y su cobro en caja comparten el mismo número de abono');
  afirmar(contarPendientes(B6) === 0, 'Lo que bajó no queda pendiente');

  // ===== 23. B anula el abono de Ana: llega a A (deudas, saldo, caja marcada, bitácora)
  anularPago(B6, 'Ana', cajaAbonoB, '2026-11-06 09:00:00');
  afirmar(saldoCliente(B6, 'Ana') === 30 && deudas(B6).filter((x) => x.includes('Ana')).join(',').includes('=20|pendiente') , 'En B, anular el abono devuelve las deudas de Ana (20 y 10) y su saldo (30)');
  await sB6.sincronizar();
  await sA6.sincronizar();
  afirmar(JSON.stringify(deudas(A6)) === JSON.stringify(deudas(B6)) && saldoCliente(A6, 'Ana') === 30, 'La anulación llega a A: mismas deudas y Ana debe 30');
  afirmar(cuantos(A6, 'SELECT COUNT(*) AS n FROM pago_deuda WHERE anulado = 1') === 2 && cuantos(A6, "SELECT COUNT(*) AS n FROM movimiento_caja WHERE pago_anulado = 1") === 1, 'En A los pagos quedan anulados y el cobro en caja marcado «anulado»');
  afirmar(cuantos(A6, 'SELECT COUNT(*) AS n FROM bitacora_anulacion_pago') === 1, 'La bitácora de anulaciones llega a A');
  afirmar(saldoCaja(A6) === saldoCaja(B6), 'La caja (una sola) queda igual en los dos');
  afirmar(uno<{ u: string | null }>(A6, "SELECT fecha_ultimo_pago AS u FROM cliente WHERE nombre = 'Ana'").u === null, 'Sin pagos vigentes, Ana ya no tiene «último pago»');
  afirmar(contarPendientes(A6) === 0 && contarPendientes(B6) === 0, 'Tras la anulación nadie queda con pendientes (no hay vaivén)');

  // ===== 24. Los dos cobran a la vez a Ana: nadie pierde un pago y los saldos quedan iguales
  pagarFiado(A6, 'Ana', 10, '2026-11-07 09:00:00');
  pagarFiado(B6, 'Ana', 15, '2026-11-07 09:00:05');
  await sA6.sincronizar();
  await sB6.sincronizar();
  await sA6.sincronizar();
  afirmar(JSON.stringify(deudas(A6)) === JSON.stringify(deudas(B6)), 'Cobros simultáneos: las deudas quedan IGUALES en los dos celulares');
  afirmar(saldoCliente(A6, 'Ana') === saldoCliente(B6, 'Ana') && saldoCliente(A6, 'Ana') === 10, 'Cobros simultáneos: Ana queda debiendo lo mismo en los dos (10)');
  afirmar(saldoCaja(A6) === saldoCaja(B6) && cuantos(A6, 'SELECT COUNT(*) AS n FROM pago_deuda') === cuantos(B6, 'SELECT COUNT(*) AS n FROM pago_deuda'), 'La caja y los pagos registrados son los mismos en los dos');
  const abonosA = A6.consultar<{ n: number }>('SELECT COUNT(DISTINCT abono_id) AS n FROM pago_deuda')[0]?.n;
  afirmar(abonosA === B6.consultar<{ n: number }>('SELECT COUNT(DISTINCT abono_id) AS n FROM pago_deuda')[0]?.n, 'Los dos celulares cuentan los mismos abonos (cada uno con su propio numerador)');

  // ===== 25. Anular en B una venta al fiado hecha en A: su deuda queda en 0 en los dos
  const ventaAnaB = uno<{ id: number }>(B6, "SELECT id FROM venta WHERE fecha_hora = '2026-11-02 09:00:00'").id;
  anularVentaFiado(B6, ventaAnaB, 'Ana', '2026-11-08 09:00:00');
  await sB6.sincronizar();
  await sA6.sincronizar();
  afirmar(JSON.stringify(deudas(A6)) === JSON.stringify(deudas(B6)) && saldoCliente(A6, 'Ana') === 0 && saldoCliente(B6, 'Ana') === 0, 'Anular una venta al fiado en B deja su deuda en 0 y a Ana sin deuda, en los dos');
  afirmar(uno<{ c: string | null }>(A6, "SELECT fecha_compromiso AS c FROM cliente WHERE nombre = 'Ana'").c === null, 'Y sin deuda, desaparece su fecha de compromiso en los dos');

  // ===== 26. Cobrar una deuda ANTIGUA desde otro celular da el saldo correcto
  pagarFiado(B6, 'Luis', 20, '2026-11-09 09:00:00');
  await sB6.sincronizar();
  await sA6.sincronizar();
  afirmar(saldoCliente(B6, 'Luis') === 40 && saldoCliente(A6, 'Luis') === 40, 'Luis pagó 20 de su deuda antigua (60): queda debiendo 40 en los dos');
  afirmar(JSON.stringify(deudas(A6)) === JSON.stringify(deudas(B6)), 'Las deudas de Luis son iguales en los dos celulares');

  // ===== 27. La promesa de pago se comparte y se borra al saldar
  B6.ejecutar("UPDATE cliente SET fecha_compromiso = '2026-12-20', ultimo_recordatorio_en = '2026-11-10 08:00:00' WHERE nombre = 'Luis'");
  await sB6.sincronizar();
  await sA6.sincronizar();
  afirmar(uno<{ c: string; r: string }>(A6, "SELECT fecha_compromiso AS c, ultimo_recordatorio_en AS r FROM cliente WHERE nombre = 'Luis'").c === '2026-12-20', 'La promesa de pago y el último recordatorio hechos en B llegan a A');
  pagarFiado(A6, 'Luis', 40, '2026-11-11 09:00:00');
  await sA6.sincronizar();
  await sB6.sincronizar();
  afirmar(saldoCliente(A6, 'Luis') === 0 && saldoCliente(B6, 'Luis') === 0 && uno<{ c: string | null }>(B6, "SELECT fecha_compromiso AS c FROM cliente WHERE nombre = 'Luis'").c === null, 'Al saldar la deuda, Luis queda en 0 y sin promesa de pago, en los dos');
  afirmar(JSON.stringify(deudas(A6)) === JSON.stringify(deudas(B6)) && contarPendientes(A6) === 0 && contarPendientes(B6) === 0, 'Todo igual y sin pendientes al final');
  const subidas6 = nube6.subidas;
  await sA6.sincronizar();
  await sB6.sincronizar();
  afirmar(nube6.subidas === subidas6, 'Sincronizar otra vez no sube nada nuevo (no hay vaivén)');

  // ===== 28. Un pago cuya deuda aún no llegó ESPERA y luego se aplica con su efecto
  const H6 = crearCelular(true, 'DISP-H');
  const clienteAna = [...nube6.filas('cliente').values()].find((f) => f.nombre === 'Ana');
  nube6.sembrar('pago_deuda', { negocio_id: N6, id: 'pago-adelantado', cliente_uuid: clienteAna?.id, deuda_uuid: 'deuda-futura', monto: 10, metodo_pago: 'efectivo', anulado: false, fecha: '2026-11-12 09:00:00', actualizado_en: '2026-11-12T00:00:00Z' });
  const sH6 = sincronizador(H6, nube6, { puedeSubir: false }, N6);
  const rH1 = await sH6.sincronizar();
  afirmar(rH1.avisos.some((a) => a.includes('esperando')) && cuantos(H6, "SELECT COUNT(*) AS n FROM pago_deuda WHERE uuid = 'pago-adelantado'") === 0, 'Un pago cuya deuda aún no llegó ESPERA (no se guarda sin su deuda)');
  nube6.sembrar('deuda_cliente', { negocio_id: N6, id: 'deuda-futura', cliente_uuid: clienteAna?.id, monto: 40, ajuste_base: 0, fecha: '2026-11-12 08:00:00', actualizado_en: '2026-11-12T00:00:00Z' });
  await sH6.sincronizar();
  afirmar(uno<{ s: number }>(H6, "SELECT saldo_pendiente AS s FROM deuda_cliente WHERE uuid = 'deuda-futura'").s === 30, 'Cuando llega la deuda (40), el pago en espera se aplica: queda en 30');


  // ================================================================================================
  // ETAPA 4c — compras (con borrado de líneas al modificar)
  // ================================================================================================
  const nube8 = new NubeFalsa();
  const N8 = 'N8';

  // ===== 29. A tenía su negocio en modo Local; sube todo y compra mercadería
  const A8 = crearCelular(false, 'DISP-A');
  A8.ejecutar("INSERT INTO producto (nombre, precio_venta, costo, stock_actual) VALUES ('Arroz', 5, 3, 10), ('Azúcar', 4, 2, 8)");
  A8.ejecutar("INSERT INTO proveedor (nombre) VALUES ('Distribuidora')");
  A8.ejecutar("INSERT INTO movimiento_caja (tipo, monto, concepto, saldo_resultante, fecha_hora) VALUES ('ingreso', 500, 'Saldo inicial', 500, '2026-11-09 08:00:00')");
  A8.ejecutar("INSERT INTO configuracion_app (clave, valor) VALUES ('modo_datos', 'nube')");
  const sA8 = sincronizador(A8, nube8, { puedeSubir: true, dispositivoId: 'DISP-A' } as never, N8);
  await sA8.subirTodo();
  const B8 = crearCelular(true, 'DISP-B');
  const sB8 = sincronizador(B8, nube8, { puedeSubir: true, dispositivoId: 'DISP-B' } as never, N8);
  await sB8.sincronizar();
  afirmar(stockDe(B8, 'Arroz') === 10 && saldoCaja(B8) === 500, 'Partida: B tiene el mismo stock (10) y la misma caja (500) que A');

  const compra1 = comprar(A8, 'Distribuidora', 'Arroz', 20, 4, '2026-11-10 09:00:00'); // total 80
  afirmar(contarPendientes(A8) >= 5 && stockDe(A8, 'Arroz') === 30 && saldoCaja(A8) === 420, 'A compra 20 de Arroz a 4: stock 30, caja 420 y varios cambios pendientes');
  await sA8.sincronizar();
  const bajaCompra = await sB8.sincronizar();
  afirmar(bajaCompra.avisos.length === 0 && cuantos(B8, 'SELECT COUNT(*) AS n FROM compra') === 1 && cuantos(B8, 'SELECT COUNT(*) AS n FROM detalle_compra') === 1, 'B baja la compra y su línea, sin avisos');
  const compraB = uno<{ total: number; proveedor: string; estado: string; dispositivo_id: string }>(B8, 'SELECT c.total AS total, p.nombre AS proveedor, c.estado AS estado, c.dispositivo_id AS dispositivo_id FROM compra c JOIN proveedor p ON p.id = c.proveedor_id');
  afirmar(compraB.total === 80 && compraB.proveedor === 'Distribuidora' && compraB.estado === 'recibida' && compraB.dispositivo_id === 'DISP-A', 'La compra en B conserva total, proveedor, estado y el celular que la hizo');
  afirmar(stockDe(B8, 'Arroz') === 30 && saldoCaja(B8) === 420, 'B queda con el mismo stock (30) y la misma caja (420) que A');
  afirmar(uno<{ costo: number }>(B8, "SELECT costo FROM producto WHERE nombre = 'Arroz'").costo === 4, 'El nuevo costo del producto también llega a B');
  afirmar(cuantos(B8, "SELECT COUNT(*) AS n FROM movimiento_inventario WHERE motivo = 'compra' AND compra_id IS NOT NULL") === 1 && cuantos(B8, "SELECT COUNT(*) AS n FROM movimiento_caja WHERE concepto = 'Compra' AND compra_id IS NOT NULL") === 1, 'El kardex y la caja de la compra quedan vinculados a la compra en B');
  afirmar(contarPendientes(A8) === 0 && contarPendientes(B8) === 0, 'No quedan pendientes');

  // ===== 30. A modifica la compra: se borra la línea vieja y entra otra; B hace lo mismo
  modificarCompra(A8, compra1, 'Arroz', 25, 4, '2026-11-11 09:00:00'); // total 100
  afirmar(stockDe(A8, 'Arroz') === 35 && saldoCaja(A8) === 400 && cuantos(A8, 'SELECT COUNT(*) AS n FROM detalle_compra') === 1, 'En A: la compra pasa a 25 (stock 35, caja 400, una sola línea)');
  await sA8.sincronizar();
  await sB8.sincronizar();
  afirmar(JSON.stringify(lineasDeCompra(B8)) === JSON.stringify(lineasDeCompra(A8)) && lineasDeCompra(B8).join() === '2026-11-10 09:00:00:25', 'En B se borró la línea vieja y quedó solo la nueva (25)');
  afirmar([...nube8.filas('detalle_compra').values()].filter((f) => f.eliminado_en).length === 1, 'En la nube la línea vieja queda marcada como eliminada (no se borra)');
  afirmar(stockDe(B8, 'Arroz') === 35 && saldoCaja(B8) === 400 && uno<{ t: number }>(B8, 'SELECT total AS t FROM compra').t === 100, 'B queda con stock 35, caja 400 y la compra en 100');
  afirmar(contarPendientes(A8) === 0 && contarPendientes(B8) === 0, 'Tras modificar nadie queda con pendientes (no hay vaivén)');

  // ===== 31. B anula la compra que hizo A
  const compraEnB = uno<{ id: number }>(B8, 'SELECT id FROM compra').id;
  anularCompra(B8, compraEnB, 'Arroz', '2026-11-12 09:00:00');
  await sB8.sincronizar();
  await sA8.sincronizar();
  afirmar(uno<{ e: string }>(A8, 'SELECT estado AS e FROM compra').e === 'anulada' && stockDe(A8, 'Arroz') === 10 && stockDe(B8, 'Arroz') === 10, 'La anulación hecha en B llega a A: compra anulada y stock de vuelta a 10 en los dos');
  afirmar(saldoCaja(A8) === 500 && saldoCaja(B8) === 500, 'La caja vuelve a 500 en los dos');

  // ===== 32. Una línea que se crea y se borra ANTES de sincronizar no rompe nada
  const compra2 = comprar(A8, 'Distribuidora', 'Azúcar', 10, 2, '2026-11-13 09:00:00'); // total 20
  modificarCompra(A8, compra2, 'Azúcar', 12, 2, '2026-11-13 09:30:00'); // total 24; la primera línea nunca llegó a subirse
  const rA2 = await sA8.sincronizar();
  afirmar(rA2.avisos.length === 0 && [...nube8.filas('detalle_compra').values()].filter((f) => f.compra_uuid === uno<{ u: string }>(A8, 'SELECT uuid AS u FROM compra WHERE id = ?', [compra2]).u && !f.eliminado_en).length === 1, 'En la nube solo queda la línea vigente de la compra (la borrada antes de subir no aparece)');
  await sB8.sincronizar();
  afirmar(stockDe(B8, 'Azúcar') === 20 && stockDe(A8, 'Azúcar') === 20 && JSON.stringify(lineasDeCompra(A8)) === JSON.stringify(lineasDeCompra(B8)), 'B recibe la compra modificada: Azúcar 20 y las mismas líneas que A');
  afirmar(contarPendientes(A8) === 0, 'Nada queda pendiente');

  // ===== 33. Editar solo la descripción de una línea también llega
  A8.ejecutar("UPDATE detalle_compra SET descripcion = 'Marca Costeño' WHERE compra_id = ?", [compra2]);
  await sA8.sincronizar();
  await sB8.sincronizar();
  afirmar(uno<{ d: string }>(B8, "SELECT d.descripcion AS d FROM detalle_compra d JOIN compra c ON c.id = d.compra_id WHERE c.fecha = '2026-11-13 09:00:00'").d === 'Marca Costeño', 'La descripción de una línea editada en A llega a B');

  // ===== 34. Un celular nuevo recibe solo las líneas vigentes y todo vinculado
  const C8 = crearCelular(true, 'DISP-C');
  const sC8 = sincronizador(C8, nube8, { puedeSubir: false }, N8);
  const rC8 = await sC8.sincronizar();
  afirmar(rC8.avisos.length === 0 && JSON.stringify(lineasDeCompra(C8)) === JSON.stringify(lineasDeCompra(A8)) && cuantos(C8, 'SELECT COUNT(*) AS n FROM detalle_compra') === 2, 'El celular nuevo recibe solo las 2 líneas vigentes (no las borradas)');
  afirmar(stockDe(C8, 'Arroz') === 10 && stockDe(C8, 'Azúcar') === 20 && saldoCaja(C8) === saldoCaja(A8), 'Y queda con el mismo stock y la misma caja');
  afirmar(cuantos(C8, 'SELECT COUNT(*) AS n FROM movimiento_inventario WHERE compra_id IS NOT NULL') === cuantos(A8, 'SELECT COUNT(*) AS n FROM movimiento_inventario WHERE compra_id IS NOT NULL'), 'Todos los movimientos de kardex de compras quedan vinculados a su compra, también en el celular nuevo');
  afirmar(cuantos(C8, 'SELECT COUNT(*) AS n FROM movimiento_caja WHERE compra_id IS NOT NULL') === cuantos(A8, 'SELECT COUNT(*) AS n FROM movimiento_caja WHERE compra_id IS NOT NULL'), 'Y los de caja también');
  afirmar(uno<{ e: string }>(C8, "SELECT estado AS e FROM compra WHERE fecha = '2026-11-10 09:00:00'").e === 'anulada', 'La compra anulada llega como anulada');

  // ===== 35. Una línea cuya compra aún no llega espera
  const D8 = crearCelular(true, 'DISP-D');
  const productoArroz8 = [...nube8.filas('producto').values()].find((f) => f.nombre === 'Arroz');
  nube8.sembrar('detalle_compra', { negocio_id: N8, id: 'linea-adelantada', compra_uuid: 'compra-futura', producto_uuid: productoArroz8?.id, cantidad: 1, costo_unitario: 1, subtotal: 1, actualizado_en: '2026-11-20T00:00:00Z' });
  const sD8 = sincronizador(D8, nube8, { puedeSubir: false }, N8);
  const rD8 = await sD8.sincronizar();
  afirmar(rD8.avisos.some((a) => a.includes('esperando')) && cuantos(D8, "SELECT COUNT(*) AS n FROM detalle_compra WHERE uuid = 'linea-adelantada'") === 0, 'Una línea cuya compra aún no llegó ESPERA');
  nube8.sembrar('compra', { negocio_id: N8, id: 'compra-futura', fecha: '2026-11-20 10:00:00', total: 1, estado: 'recibida', actualizado_en: '2026-11-20T00:00:00Z' });
  await sD8.sincronizar();
  afirmar(cuantos(D8, "SELECT COUNT(*) AS n FROM detalle_compra WHERE uuid = 'linea-adelantada'") === 1, 'Cuando llega la compra, la línea en espera se aplica');

  // ===== 36. Modo Local: comprar, modificar y borrar líneas no anota nada
  const L8 = crearCelular(false);
  L8.ejecutar("INSERT INTO producto (nombre, precio_venta, costo, stock_actual) VALUES ('Arroz', 5, 3, 10)");
  L8.ejecutar("INSERT INTO proveedor (nombre) VALUES ('P')");
  const cl = comprar(L8, 'P', 'Arroz', 5, 3, '2026-11-01 09:00:00');
  modificarCompra(L8, cl, 'Arroz', 6, 3, '2026-11-01 10:00:00');
  afirmar(contarPendientes(L8) === 0 && cuantos(L8, "SELECT COUNT(*) AS n FROM cola_cambios") === 0, 'En modo Local, comprar y modificar compras (con borrado de líneas) NO anota nada');

  // ===== 20. Un celular que ya está en la versión 45 (con datos reales) pasa a la 46 sin perder nada
  const viejo = new BdNode();
  viejo.ejecutar('PRAGMA foreign_keys = ON;');
  viejo.ejecutar(ESQUEMA);
  viejo.ejecutar("INSERT INTO configuracion_app (clave, valor) VALUES ('device_id', 'ABCD-1234')");
  viejo.ejecutar("INSERT INTO producto (nombre, precio_venta, costo, stock_actual) VALUES ('Arroz', 5, 3, 17)");
  viejo.ejecutar("INSERT INTO venta (fecha_hora, metodo_pago, subtotal, total) VALUES ('2026-11-01 09:00:00', 'efectivo', 15, 15)");
  viejo.ejecutar('INSERT INTO detalle_venta (venta_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal, ganancia_linea) VALUES (1, 1, 3, 5, 3, 15, 6)');
  viejo.ejecutar("INSERT INTO movimiento_caja (tipo, monto, concepto, saldo_resultante, fecha_hora) VALUES ('ingreso', 15, 'Venta', 15, '2026-11-01 09:00:00')");
  viejo.transaccion(() => {
    for (const s of sentenciasMigracion0044()) viejo.ejecutar(s);
    for (const s of sentenciasMigracion0045()) viejo.ejecutar(s);
    viejo.ejecutar("INSERT INTO configuracion_app (clave, valor) VALUES ('version_esquema', '45')");
  });
  const ventaAntes = uno<{ uuid: string; actualizado_en: string }>(viejo, 'SELECT uuid, actualizado_en FROM venta');
  afirmar(leerVersionEsquema(viejo as unknown as BaseDatosLocal) === 45, 'Partida: un celular en la versión 45 con una venta, su línea y su caja');
  aplicarMigraciones(viejo as unknown as BaseDatosLocal);
  afirmar(leerVersionEsquema(viejo as unknown as BaseDatosLocal) === 48, 'Al abrir la app nueva pasa a la versión 48 (aplica la 0046, 0047 y 0048)');
  const ventaDespues = uno<{ uuid: string; actualizado_en: string; dispositivo_id: string; total: number }>(viejo, 'SELECT uuid, actualizado_en, dispositivo_id, total FROM venta');
  afirmar(ventaDespues.uuid === ventaAntes.uuid && ventaDespues.actualizado_en === ventaAntes.actualizado_en && ventaDespues.total === 15, 'La venta conserva su uuid, su fecha y su total');
  afirmar(ventaDespues.dispositivo_id === 'ABCD-1234' && cuantos(viejo, "SELECT COUNT(*) AS n FROM movimiento_caja WHERE dispositivo_id = 'ABCD-1234'") === 1, 'Las ventas y la caja existentes quedan marcadas con el celular de este teléfono');
  afirmar(contarPendientes(viejo) === 0, 'En modo Local no se anota nada tras migrar');
  viejo.ejecutar("INSERT INTO configuracion_app (clave, valor) VALUES ('modo_datos', 'nube')");
  viejo.ejecutar("INSERT INTO venta (fecha_hora, metodo_pago, subtotal, total) VALUES ('2026-11-02 09:00:00', 'efectivo', 5, 5)");
  afirmar(contarPendientes(viejo) === 1 && uno<{ d: string }>(viejo, 'SELECT dispositivo_id AS d FROM venta WHERE total = 5').d === 'ABCD-1234', 'En modo Nube, una venta nueva queda anotada con su celular de origen');
  viejo.ejecutar('UPDATE producto SET stock_actual = 1 WHERE id = 1');
  afirmar(contarPendientes(viejo) === 1, 'Cambiar el stock a mano (sin movimiento) NO se anota');

  console.log('\n🎉 Sincronización del catálogo, ventas, kardex, caja, fiados y compras: todo bien.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
