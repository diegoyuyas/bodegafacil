/**
 * Etapa 1 del plan multi-celular: «base lista, sin nube».
 * Comprueba la migración 0044 (uuid, fechas de cambio, borrado lógico, cola de cambios), el control de
 * versión de la base, la copia de seguridad previa, la transacción y el ajuste «Modo de datos».
 *
 * Necesita sql.js (como probar-migracion.ts): córrela en tu PC.
 * Uso: npx tsx scripts/probar-etapa1-base-nube.ts
 */
import path from 'node:path';
import { BaseDatosLocal } from '../src/infraestructura/sqlite/base-datos';
import { ESQUEMA_SQL } from '../src/infraestructura/sqlite/esquema-sql.generado';
import { obtenerMotorSqlJs } from '../src/infraestructura/sqlite/motor';
import { ConfiguracionRepositorioSqlite } from '../src/infraestructura/sqlite/configuracion.repositorio';
import { CLAVE_VERSION_ESQUEMA, VERSION_ESQUEMA_ACTUAL, leerVersionEsquema } from '../src/infraestructura/sqlite/migraciones';
import { TABLAS_SINCRONIZABLES } from '../src/infraestructura/sqlite/migracion-0044';
import {
  CLAVE_MODO_DATOS,
  MODO_NUBE_DISPONIBLE,
  guardarModoDatos,
  interpretarModoDatos,
  leerModoDatos,
} from '../src/core/modo-datos';

function afirmar(condicion: boolean, mensaje: string): void {
  if (!condicion) throw new Error(`❌ Falló: ${mensaje}`);
  console.log(`✅ ${mensaje}`);
}

/** Primera fila de un resultado; falla con mensaje claro si no hay ninguna. */
function primera<T>(filas: T[]): T {
  const fila = filas[0];
  if (fila === undefined) throw new Error('❌ Falló: la consulta no devolvió filas');
  return fila;
}

const localizarArchivo = () => path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
const COLUMNAS_NUEVAS = ['uuid', 'eliminado_en', 'actualizado_en', 'catalogo_en', 'dispositivo_id']; // las agregan la 0044, 0045 y 0046
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type BdSql = InstanceType<Awaited<ReturnType<typeof obtenerMotorSqlJs>>['Database']>;

/** Todas las filas de cada tabla SIN las columnas que agrega la 0044, para comparar antes/después. */
function fotoDeDatos(db: BdSql): Record<string, string> {
  const foto: Record<string, string> = {};
  const tablas = (db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")[0]?.values ?? []).map((f) => String(f[0]));
  for (const nombre of tablas) {
    if (nombre === 'cola_cambios' || nombre === 'configuracion_app') continue;
    const columnas = (db.exec(`PRAGMA table_info(${nombre})`)[0]?.values ?? []).map((f) => String(f[1])).filter((c) => !COLUMNAS_NUEVAS.includes(c));
    foto[nombre] = JSON.stringify(db.exec(`SELECT ${columnas.join(', ')} FROM ${nombre} ORDER BY rowid`)[0]?.values ?? []);
  }
  return foto;
}

async function main() {
  const SQL = await obtenerMotorSqlJs(localizarArchivo);

  // 1. Base ANTIGUA (esquema anterior a la 0044) con datos de todo un poco.
  const dbVieja = new SQL.Database();
  dbVieja.run(ESQUEMA_SQL);
  dbVieja.run("INSERT INTO categoria (nombre) VALUES ('Abarrotes')");
  dbVieja.run('INSERT INTO producto (nombre, precio_venta, costo, stock_actual) VALUES (?, ?, ?, ?), (?, ?, ?, ?)', ['Arroz', 5, 3, 10, 'Azúcar', 4, 2, 8]);
  dbVieja.run('INSERT INTO cliente (nombre, telefono, saldo_pendiente) VALUES (?, ?, ?)', ['Cliente Uno', '987654321', 25.5]);
  dbVieja.run("INSERT INTO proveedor (nombre) VALUES ('Proveedor Uno')");
  dbVieja.run("INSERT INTO venta (cliente_id, metodo_pago, subtotal, total) VALUES (1, 'fiado', 10, 10)");
  dbVieja.run('INSERT INTO detalle_venta (venta_id, producto_id, cantidad, precio_unitario, costo_unitario, subtotal, ganancia_linea) VALUES (1, 1, 2, 5, 3, 10, 4)');
  dbVieja.run("INSERT INTO deuda_cliente (cliente_id, venta_id, monto, saldo_pendiente) VALUES (1, 1, 10, 10)");
  dbVieja.run("INSERT INTO movimiento_caja (tipo, monto, concepto, metodo_pago, saldo_resultante) VALUES ('ingreso', 10, 'Venta #1', 'efectivo', 10)");
  dbVieja.run("INSERT INTO movimiento_inventario (producto_id, tipo, cantidad, motivo, stock_resultante) VALUES (1, 'salida', 2, 'venta', 8)");
  dbVieja.run("INSERT INTO usuario (nombre, nombre_clave, clave_hash, clave_sal, clave_iteraciones) VALUES ('Diego', 'diego', 'h', 's', 1)");
  dbVieja.run("INSERT INTO serie_comprobante (tipo, serie) VALUES ('boleta', '001')");
  dbVieja.run("INSERT INTO usuario_serie (usuario_id, tipo, serie_id) VALUES (1, 'boleta', 1)");
  dbVieja.run("INSERT INTO actividad_usuario (fecha_hora, usuario_id, accion, entidad) VALUES ('2026-09-29 10:00:00', 1, 'crear', 'venta')");
  const bytesViejos = dbVieja.export();
  dbVieja.close();
  const copiaDeLosBytesViejos = Uint8Array.from(bytesViejos);

  const antes = new SQL.Database(bytesViejos);
  const columnasAntes = (antes.exec('PRAGMA table_info(cliente)')[0]?.values ?? []).map((f) => String(f[1]));
  antes.close();
  afirmar(!columnasAntes.includes('uuid'), 'La base de partida es anterior a la 0044 (cliente sin uuid)');

  // 2. Abrirla como la app: debe sacar la copia ANTES de migrar y migrar sola.
  let copias = 0;
  const registro: { copia: Uint8Array | null } = { copia: null };
  const bd = await BaseDatosLocal.crear({
    localizarArchivo,
    datosPrevios: bytesViejos,
    antesDeMigrar: (copia) => {
      copias += 1;
      registro.copia = Uint8Array.from(copia);
    },
  });
  afirmar(copias === 1, 'Antes de migrar se pidió la copia de seguridad (una sola vez)');
  afirmar(
    registro.copia !== null && Buffer.compare(Buffer.from(registro.copia), Buffer.from(copiaDeLosBytesViejos)) === 0,
    'La copia de seguridad es idéntica, byte a byte, a la base original (antes de tocarla)',
  );
  afirmar(bd.seMigroAlAbrir, 'La base avisa que se migró al abrir (para guardarla de inmediato)');
  afirmar(leerVersionEsquema(bd) === VERSION_ESQUEMA_ACTUAL && VERSION_ESQUEMA_ACTUAL === 48, 'La versión de la base quedó anotada en 48');

  // 3. Nada se perdió ni cambió: foto completa de todas las tablas, antes (original) y después (migrada).
  const original = new SQL.Database(copiaDeLosBytesViejos);
  const migrada = new SQL.Database(bd.exportar());
  const fotoAntes = fotoDeDatos(original);
  const fotoDespues = fotoDeDatos(migrada);
  original.close();
  migrada.close();
  afirmar(
    Object.keys(fotoAntes).join(',') === Object.keys(fotoDespues).join(',') && Object.keys(fotoAntes).length >= 18,
    'La base migrada tiene las mismas tablas de datos que la original',
  );
  for (const nombre of Object.keys(fotoAntes)) {
    afirmar(fotoAntes[nombre] === fotoDespues[nombre], `${nombre}: todas las filas y columnas de antes siguen idénticas`);
  }
  const productos = bd.consultar<{ nombre: string; stock_actual: number }>('SELECT nombre, stock_actual FROM producto ORDER BY id');
  afirmar(productos.length === 2 && productos[0]?.nombre === 'Arroz' && productos[0]?.stock_actual === 10, 'Los productos siguen con sus mismos datos');
  const cliente = primera(bd.consultar<{ nombre: string; saldo_pendiente: number }>('SELECT nombre, saldo_pendiente FROM cliente'));
  afirmar(cliente?.nombre === 'Cliente Uno' && cliente.saldo_pendiente === 25.5, 'El cliente y su saldo siguen iguales');
  afirmar(primera(bd.consultar<{ total: number }>('SELECT total FROM venta WHERE id = 1'))?.total === 10, 'La venta sigue igual');
  afirmar(bd.consultar<{ id: number }>('SELECT id FROM producto ORDER BY id').map((f) => f.id).join(',') === '1,2', 'Los IDs numéricos no cambiaron');

  // 4. Cada fila existente tiene uuid válido y único, y fecha de cambio.
  for (const { tabla } of TABLAS_SINCRONIZABLES) {
    const r = primera(
      bd.consultar<{ n: number; distintos: number; validos: number; sin_fecha: number }>(
        `SELECT COUNT(*) AS n, COUNT(DISTINCT uuid) AS distintos, COALESCE(SUM(uuid IS NOT NULL), 0) AS validos, COALESCE(SUM(actualizado_en IS NULL), 0) AS sin_fecha FROM ${tabla}`,
      ),
    );
    const uuids = bd.consultar<{ uuid: string }>(`SELECT uuid FROM ${tabla}`).map((f) => f.uuid);
    afirmar(
      r.distintos === r.n && r.validos === r.n && r.sin_fecha === 0 && uuids.every((u) => UUID_V4.test(u)),
      `${tabla}: ${r.n} fila(s), todas con uuid v4 único y fecha de cambio`,
    );
  }
  afirmar(primera(bd.consultar<{ n: number }>('SELECT COUNT(*) AS n FROM cola_cambios')).n === 0, 'La cola de cambios existe y está vacía');
  afirmar(primera(bd.consultar<{ n: number }>('SELECT COUNT(*) AS n FROM producto WHERE eliminado_en IS NOT NULL')).n === 0, 'Nada quedó marcado como eliminado');

  // 5. Triggers: filas nuevas y cambios.
  bd.ejecutar("INSERT INTO producto (nombre, precio_venta, costo) VALUES ('Nuevo', 1, 1)");
  const nuevo = primera(bd.consultar<{ uuid: string | null; actualizado_en: string | null }>("SELECT uuid, actualizado_en FROM producto WHERE nombre = 'Nuevo'"));
  afirmar(!!nuevo.uuid && UUID_V4.test(nuevo.uuid) && !!nuevo.actualizado_en, 'Un producto nuevo recibe solo su uuid y su fecha');
  bd.ejecutar("UPDATE cliente SET actualizado_en = '2000-01-01 00:00:00' WHERE id = 1");
  bd.ejecutar('UPDATE cliente SET saldo_pendiente = 30 WHERE id = 1');
  afirmar(primera(bd.consultar<{ a: string }>('SELECT actualizado_en AS a FROM cliente WHERE id = 1')).a !== '2000-01-01 00:00:00', 'Cambiar un cliente actualiza su fecha de cambio sola');
  bd.ejecutar("INSERT INTO cliente (nombre, uuid, actualizado_en) VALUES ('De la nube', 'uuid-de-prueba', '2020-01-01 00:00:00')");
  const deNube = primera(bd.consultar<{ uuid: string; actualizado_en: string }>("SELECT uuid, actualizado_en FROM cliente WHERE nombre = 'De la nube'"));
  afirmar(deNube.uuid === 'uuid-de-prueba' && deNube.actualizado_en === '2020-01-01 00:00:00', 'Si una fila ya trae uuid y fecha (de la nube), se respetan');
  let rechazo = false;
  try {
    bd.ejecutar("INSERT INTO cliente (nombre, uuid) VALUES ('Repetido', 'uuid-de-prueba')");
  } catch {
    rechazo = true;
  }
  afirmar(rechazo, 'Dos filas no pueden tener el mismo uuid');

  // 6. Volver a abrir la base ya migrada: no migra de nuevo, no pide copia y los uuid NO cambian.
  const uuidsAntes = bd.consultar<{ uuid: string }>('SELECT uuid FROM producto ORDER BY id').map((f) => f.uuid).join('|');
  let copiasSegundaVez = 0;
  const bd2 = await BaseDatosLocal.crear({ localizarArchivo, datosPrevios: bd.exportar(), antesDeMigrar: () => void (copiasSegundaVez += 1) });
  afirmar(copiasSegundaVez === 0 && !bd2.seMigroAlAbrir, 'Al reabrir una base ya migrada no se vuelve a migrar ni a copiar');
  afirmar(bd2.consultar<{ uuid: string }>('SELECT uuid FROM producto ORDER BY id').map((f) => f.uuid).join('|') === uuidsAntes, 'Los uuid se conservan al reabrir (no se vuelven a inventar)');

  // 7. Base nueva: ya nace con todo y anotada.
  const bdNueva = await BaseDatosLocal.crear({ localizarArchivo });
  afirmar(leerVersionEsquema(bdNueva) === 48, 'Una base nueva nace en la versión 48');
  afirmar(
    TABLAS_SINCRONIZABLES.every(({ tabla }) => bdNueva.consultar<{ name: string }>(`PRAGMA table_info(${tabla})`).some((c) => c.name === 'uuid')),
    'Una base nueva tiene uuid en las 18 tablas que se sincronizarán',
  );

  // 8. Si la migración falla, se revierte todo y la base original no se toca.
  const dbRota = new SQL.Database(copiaDeLosBytesViejos);
  dbRota.run('ALTER TABLE cliente ADD COLUMN uuid TEXT'); // choca con la 0044 a mitad de camino
  const bytesRotos = dbRota.export();
  dbRota.close();
  let mensajeFallo = '';
  try {
    await BaseDatosLocal.crear({ localizarArchivo, datosPrevios: bytesRotos });
  } catch (error) {
    mensajeFallo = error instanceof Error ? error.message.toLowerCase() : '';
  }
  afirmar(mensajeFallo.includes('duplicate column'), 'Si la migración falla a mitad, la apertura se detiene con error (no deja la base a medias)');

  // 9. Si no se puede guardar la copia de seguridad, NO se migra.
  let seMigroSinCopia = true;
  try {
    await BaseDatosLocal.crear({
      localizarArchivo,
      datosPrevios: copiaDeLosBytesViejos,
      antesDeMigrar: () => {
        throw new Error('sin espacio');
      },
    });
  } catch {
    seMigroSinCopia = false;
  }
  afirmar(!seMigroSinCopia, 'Si falla el guardado de la copia de seguridad, no se migra');

  // 10. Modo de datos.
  const config = new ConfiguracionRepositorioSqlite(bd);
  afirmar(leerModoDatos(config) === 'local', 'Sin ajuste guardado, el modo de datos es Local');
  afirmar(interpretarModoDatos('cualquier cosa') === 'local' && interpretarModoDatos(null) === 'local', 'Un valor raro o vacío se toma como Local');
  guardarModoDatos(config, 'local');
  afirmar(config.obtenerValor(CLAVE_MODO_DATOS) === 'local', 'Se puede guardar el modo Local');
  afirmar(MODO_NUBE_DISPONIBLE === true, 'Desde la Etapa 2b el modo Nube se puede elegir');
  guardarModoDatos(config, 'nube');
  afirmar(config.obtenerValor(CLAVE_MODO_DATOS) === 'nube' && leerModoDatos(config) === 'nube', 'Se puede guardar el modo Nube y se lee de vuelta');
  guardarModoDatos(config, 'local');
  afirmar(leerModoDatos(config) === 'local', 'Y se puede volver a Local');
  afirmar(config.obtenerValor(CLAVE_VERSION_ESQUEMA) === '48', 'La versión de la base se guarda en la configuración');

  console.log('\n🎉 Etapa 1: la base está lista para sincronizar y los datos existentes no cambian.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
