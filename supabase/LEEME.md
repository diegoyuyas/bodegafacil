# Supabase: base de seguridad y cuentas

Solo para el proyecto de **pruebas** (`ITECTDY_TST1`). No ejecutar en `ITECTDY_PRD1`.

## Orden de ejecución (SQL Editor → New query → pegar todo → Run)
| Archivo | Qué hace | Resultado esperado |
|---|---|---|
| `001_base_seguridad.sql` | Tablas de cuentas, invitaciones y `producto`, con RLS | «Success» (ya lo ejecutaste) |
| `002_prueba_aislamiento.sql` | 44 pruebas con negocios falsos | Error rojo que empieza con ✅ |
| `003_multicelular.sql` | Código de negocio y permiso «multi-celular» | «Success» |
| `004_prueba_multicelular.sql` | 10 pruebas del permiso y del código | Error rojo que empieza con ✅ |
| `005_catalogo.sql` | Tablas `categoria`, `cliente`, `proveedor` en la nube y regla «gana el último» | «Success» |
| `006_prueba_catalogo.sql` | 12 pruebas de aislamiento, permiso y «gana el último» | Error rojo que empieza con ✅ |
| `007_ventas.sql` | Tablas `venta`, `detalle_venta`, `movimiento_inventario`, `movimiento_caja` y la reserva de series | «Success» |
| `008_prueba_ventas.sql` | 20 pruebas de aislamiento, filas que no cambian, «gana el último» y series | Error rojo que empieza con ✅ |
| `009_fiados.sql` | Tablas `deuda_cliente`, `pago_deuda`, `bitacora_anulacion_pago` y columnas nuevas de `cliente` y `movimiento_caja` | «Success» |
| `010_prueba_fiados.sql` | 13 pruebas de aislamiento, deudas que no cambian y «gana el último» en pagos anulados | Error rojo que empieza con ✅ |
| `011_compras.sql` | Tablas `compra` y `detalle_compra` (las líneas borradas se marcan, no se borran) | «Success» |
| `012_prueba_compras.sql` | 12 pruebas de aislamiento, «gana el último» y líneas eliminadas | Error rojo que empieza con ✅ |

Las pruebas (`002` y `004`) terminan con un **error rojo a propósito**: así Postgres deshace los datos falsos.
Empieza con ✅ → pasaron todas. Empieza con ❌ → copia el informe completo. Cualquier otro error → copia el texto tal cual.
Después de ejecutar `003`, `002` se puede volver a correr y sigue pasando.

## Cómo activar «multi-celular» a un negocio (a mano)
1. **Table Editor** → tabla `negocio` → busca la fila por su nombre (o por su `codigo`).
2. En `multi_celular_hasta` escribe la fecha **con hora y zona**, por ejemplo: `2027-01-31 23:59:59-05`.
   (Sin hora ni zona, Supabase toma las 00:00 UTC y en Perú vence la tarde anterior.)
3. **Save**. Para quitarlo: borra el valor o pon una fecha pasada.
Sin multi-celular vigente la persona puede leer sus datos, pero no escribir datos sincronizados (hoy: productos).

## Dónde está la configuración de la app
`src/infraestructura/nube/config-nube.ts`: la URL y la clave **pública** (`sb_publishable_…`) de `ITECTDY_TST1`.
Antes de entregar a un negocio real hay que cambiarlas por las de `ITECTDY_PRD1` y generar el APK de nuevo.
Nunca poner la clave `secret` ni `service_role` en la app.

## Qué se sincroniza
- **Etapa 3:** categorías, productos, clientes y proveedores.
- **Etapa 4a:** ventas, líneas de venta, kardex (movimientos de inventario) y caja. La caja es **una sola** para todos los celulares.
- **Etapa 4b:** fiados: deudas, pagos (abonos), bitácora de pagos anulados, y la fecha de compromiso y último recordatorio de cada cliente.
- **Etapa 4c:** compras y sus líneas. Si al modificar una compra se borra una línea, en la nube queda marcada con `eliminado_en` y los demás celulares la borran de su copia.
- El **stock**, el **saldo de caja** y los **saldos de deudas y de clientes** no se copian: cada celular los lleva con los movimientos,
  los pagos y las anulaciones (un pago resta, anular un pago suma, anular la venta deja la deuda en 0), cada cambio aplicado una sola vez.
- Cada **serie de comprobantes** (ej. B001) pertenece a UN solo celular: se reserva en la nube (`serie_reservada`). Un celular en modo Nube
  no emite con una serie que no tenga reservada.
Para que un celular **suba** cambios, el negocio necesita multi-celular vigente (ver arriba). Sin eso solo descarga.

## Reglas que quedan fijas
- Cada negocio solo ve sus filas (RLS). Sin sesión no se puede nada.
- Nadie borra productos: se marcan con `eliminado_en`.
- Siempre queda al menos un administrador activo por negocio.
- Una cuenta puede crear hasta 3 negocios (freno contra abuso del plan gratis).
- Los códigos de invitación son de un solo uso, vencen y solo se guarda su huella; 5 intentos fallidos por hora bloquean la cuenta.
- Por ahora cualquier miembro activo puede leer y escribir el catálogo; los permisos por rol se afinan más adelante.
- «Gana el último»: si dos celulares editan lo mismo, queda la edición más nueva; con la misma fecha, la que llegó última a la nube. Una escritura más vieja que la guardada se ignora sin error.
