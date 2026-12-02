/**
 * Vende Fácil — A qué proyecto de Supabase se conecta la app
 * ------------------------------------------------------------
 * HOY apunta al proyecto de PRUEBAS (ITECTDY_TST1). Antes de entregar a un negocio real hay que
 * cambiar estos dos valores por los de producción (ITECTDY_PRD1) y volver a generar el APK.
 *
 * La clave es la PÚBLICA («publishable»): está hecha para ir dentro de las apps. La seguridad la dan
 * las reglas RLS del servidor. NUNCA poner aquí la clave `secret` ni la `service_role`.
 */
import { ClienteNube, type ConfigNube } from './cliente-nube';
import { almacenSesionLocal } from './sesion-nube';

export const CONFIG_NUBE: ConfigNube = {
  url: 'https://nihguwbfewyqtpolqkwv.supabase.co',
  claveAnon: 'sb_publishable_PwBWiqx6uvb62ZVJrIEs2g_rJTSQbne',
};

let cliente: ClienteNube | null = null;

export function obtenerClienteNube(): ClienteNube {
  if (!cliente) cliente = new ClienteNube(CONFIG_NUBE, almacenSesionLocal);
  return cliente;
}
