/**
 * Vende Fácil — Migración 0048: compras listas para sincronizar (Etapa 4c).
 * ------------------------------------------------------------
 *  - compra y detalle_compra: triggers que anotan en `cola_cambios` (mismas reglas de la 0046). La compra lleva además
 *    `dispositivo_id` (qué celular compró).
 *  - detalle_compra: cuando se BORRA una línea (la app lo hace al modificar una compra) se anota como «eliminar» con el uuid
 *    de la línea. Así la nube la marca como eliminada y los demás celulares la borran también.
 *    Nada se anota en modo Local ni mientras se aplican datos que bajaron de la nube.
 *
 * Solo agrega. Sin dependencias de la app, para poder probar su SQL aparte.
 */
import { MODO_NUBE, NO_APLICANDO } from './migracion-0045';
import { prepararTablaParaSincronizar, triggersDeSincronizacion } from './migracion-0046';

export interface TablaCompras {
  tabla: string;
  conDispositivo: boolean;
}

export const TABLAS_COMPRAS_LOCAL: ReadonlyArray<TablaCompras> = [
  { tabla: 'compra', conDispositivo: true },
  { tabla: 'detalle_compra', conDispositivo: false },
];

export function sentenciasMigracion0048(): string[] {
  const s: string[] = [];
  for (const { tabla, conDispositivo } of TABLAS_COMPRAS_LOCAL) {
    s.push(...prepararTablaParaSincronizar(tabla, conDispositivo));
    s.push(...triggersDeSincronizacion(tabla, conDispositivo));
  }
  s.push(
    `CREATE TRIGGER trg_detalle_compra_borrado_ad AFTER DELETE ON detalle_compra
       WHEN OLD.uuid IS NOT NULL AND ${NO_APLICANDO}
       BEGIN
         INSERT INTO cola_cambios (tabla, registro_uuid, operacion)
           SELECT 'detalle_compra', OLD.uuid, 'eliminar' WHERE ${MODO_NUBE};
       END;`,
  );
  return s;
}
