import type { RegistroActividad } from '@/core/actividad';
import type { CajaRepositorio } from '@/core/repositorios';
import { calcularSaldoCaja } from '@/core/reglas-negocio';
import type { MetodoPagoSinFiado, MovimientoCaja, ReferenciaCajaMovimiento } from '@/core/tipos';
import { ahoraLocalSql, hoyLocalSql } from '@/core/tiempo';
import type { BaseDatosLocal } from './base-datos';
import { mapearMovimientoCaja, type FilaMovimientoCaja } from './mapeadores';

// Compone a quién corresponde el movimiento, calculado en la misma consulta
// para no repetir la lógica entre listarMovimientosDeHoy/PorRango: cliente
// de la venta (ingreso por venta, egreso por anulación), cliente directo
// (cobro de fiado que no viene de una venta puntual), proveedor de la
// compra, o "Ajuste Manual" si el movimiento no tiene ninguno de los tres.
const SELECT_CON_REFERENCIA = `
  SELECT
    mc.id AS id, mc.tipo AS tipo, mc.monto AS monto, mc.concepto AS concepto,
    mc.metodo_pago AS metodo_pago, mc.venta_id AS venta_id,
    mc.saldo_resultante AS saldo_resultante, mc.fecha_hora AS fecha_hora, mc.clase AS clase, mc.compra_id AS compra_id,
    usr.nombre AS usuario_nombre,
    uan.nombre AS usuario_anulacion_nombre,
    COALESCE(v.fecha_anulacion, co.fecha_anulacion, pa.fecha_anulacion) AS fecha_anulacion,
    COALESCE((
      SELECT SUM(pd.monto)
      FROM pago_deuda pd
      JOIN deuda_cliente dc ON dc.id = pd.deuda_id
      JOIN venta vv ON vv.id = dc.venta_id
      WHERE mc.abono_id IS NOT NULL AND mc.tipo = 'ingreso'
        AND pd.abono_id = mc.abono_id AND pd.anulado = 0 AND vv.anulada = 1
        AND EXISTS (
          SELECT 1 FROM movimiento_caja d
          WHERE d.venta_id = vv.id AND d.clase = 'anulacion' AND d.concepto LIKE 'Devolución por anulación%'
        )
    ), 0) AS monto_anulado,
    CASE WHEN mc.clase != 'anulacion' AND (v.anulada = 1 OR co.estado = 'anulada' OR mc.pago_anulado = 1) THEN 1 ELSE 0 END AS anulado,
    CASE
      WHEN mc.venta_id IS NOT NULL THEN COALESCE(cli_v.nombre, 'Cliente eventual')
      WHEN mc.cliente_id IS NOT NULL THEN COALESCE(cli_d.nombre, 'Cliente eventual')
      WHEN mc.compra_id IS NOT NULL THEN COALESCE(prov.nombre, co.proveedor_nombre_libre, 'Proveedor eventual')
      ELSE 'Ajuste Manual'
    END AS referencia
  FROM movimiento_caja mc
  LEFT JOIN venta v ON v.id = mc.venta_id
  LEFT JOIN cliente cli_v ON cli_v.id = v.cliente_id
  LEFT JOIN cliente cli_d ON cli_d.id = mc.cliente_id
  LEFT JOIN compra co ON co.id = mc.compra_id
  LEFT JOIN proveedor prov ON prov.id = co.proveedor_id
  LEFT JOIN usuario usr ON usr.id = mc.usuario_id
  LEFT JOIN (
    SELECT abono_id, MAX(anulado_por) AS anulado_por, MAX(fecha_anulacion) AS fecha_anulacion
    FROM pago_deuda WHERE anulado = 1 AND abono_id IS NOT NULL GROUP BY abono_id
  ) pa ON pa.abono_id = mc.abono_id
  LEFT JOIN usuario uan ON uan.id = COALESCE(v.anulada_por, co.anulada_por, pa.anulado_por)
`;

export class CajaRepositorioSqlite implements CajaRepositorio {
  constructor(
    private readonly bd: BaseDatosLocal,
    private readonly actividad?: RegistroActividad,
  ) {}

  obtenerSaldoActual(): number {
    const fila = this.bd.consultar<{ saldo_resultante: number }>(
      // Por fecha y luego id: con varios celulares los ids no son cronológicos, pero la fecha sí.
      'SELECT saldo_resultante FROM movimiento_caja ORDER BY fecha_hora DESC, id DESC LIMIT 1',
    )[0];
    return fila?.saldo_resultante ?? 0;
  }

  registrarIngreso(
    monto: number,
    concepto: string,
    metodoPago: MetodoPagoSinFiado,
    referencia?: ReferenciaCajaMovimiento,
  ): void {
    const saldoNuevo = calcularSaldoCaja(this.obtenerSaldoActual(), monto, 0);
    this.bd.ejecutar(
      `INSERT INTO movimiento_caja
         (tipo, monto, concepto, metodo_pago, venta_id, compra_id, cliente_id, saldo_resultante, fecha_hora, clase, abono_id, usuario_id)
       VALUES ('ingreso', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        monto,
        concepto,
        metodoPago,
        referencia?.ventaId ?? null,
        referencia?.compraId ?? null,
        referencia?.clienteId ?? null,
        saldoNuevo,
        ahoraLocalSql(),
        referencia?.clase ?? 'normal',
        referencia?.abonoId ?? null,
        this.actividad?.usuarioActualId() ?? null,
      ],
    );
    // Un movimiento sin referencia es manual (desde Caja): queda en la actividad de usuarios.
    if (!referencia) {
      this.actividad?.registrar({ accion: 'caja_ingreso', entidad: 'caja', detalle: `${concepto} (${monto.toFixed(2)})`, permiso: 'movimiento_caja' });
    }
  }

  registrarEgreso(
    monto: number,
    concepto: string,
    metodoPago: MetodoPagoSinFiado,
    referencia?: ReferenciaCajaMovimiento,
  ): void {
    const saldoNuevo = calcularSaldoCaja(this.obtenerSaldoActual(), 0, monto);
    this.bd.ejecutar(
      `INSERT INTO movimiento_caja
         (tipo, monto, concepto, metodo_pago, venta_id, compra_id, cliente_id, saldo_resultante, fecha_hora, clase, abono_id, usuario_id)
       VALUES ('egreso', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        monto,
        concepto,
        metodoPago,
        referencia?.ventaId ?? null,
        referencia?.compraId ?? null,
        referencia?.clienteId ?? null,
        saldoNuevo,
        ahoraLocalSql(),
        referencia?.clase ?? 'normal',
        referencia?.abonoId ?? null,
        this.actividad?.usuarioActualId() ?? null,
      ],
    );
    if (!referencia) {
      this.actividad?.registrar({ accion: 'caja_egreso', entidad: 'caja', detalle: `${concepto} (${monto.toFixed(2)})`, permiso: 'movimiento_caja' });
    }
  }

  listarMovimientosDeHoy(): MovimientoCaja[] {
    return this.bd
      .consultar<FilaMovimientoCaja>(
        `${SELECT_CON_REFERENCIA}
         WHERE substr(mc.fecha_hora, 1, 10) = ?
         ORDER BY mc.id DESC`,
        [hoyLocalSql()],
      )
      .map(mapearMovimientoCaja);
  }

  listarMovimientosPorRango(desde: string, hasta: string): MovimientoCaja[] {
    return this.bd
      .consultar<FilaMovimientoCaja>(
        `${SELECT_CON_REFERENCIA}
         WHERE substr(mc.fecha_hora, 1, 10) >= ? AND substr(mc.fecha_hora, 1, 10) <= ?
         ORDER BY mc.fecha_hora DESC`,
        [desde, hasta],
      )
      .map(mapearMovimientoCaja);
  }
}
