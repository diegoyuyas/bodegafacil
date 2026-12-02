/**
 * Vende Fácil — Sesión de la nube guardada en ESTE celular
 * ------------------------------------------------------------
 * A propósito NO va en `configuracion_app` (la base SQLite): esa base es lo que empaquetan los
 * respaldos, la exportación y la subida a Google Drive, y los tokens de sesión no deben salir del celular.
 * Mismo criterio que `llave-privada-local.ts`.
 */
import type { AlmacenSesion, SesionNube } from './cliente-nube';

const CLAVE_STORAGE = 'vf_sesion_nube';

export const almacenSesionLocal: AlmacenSesion = {
  leer(): SesionNube | null {
    try {
      const crudo = localStorage.getItem(CLAVE_STORAGE);
      if (!crudo) return null;
      const dato = JSON.parse(crudo) as Partial<SesionNube>;
      if (
        typeof dato.accessToken === 'string' &&
        typeof dato.refreshToken === 'string' &&
        typeof dato.expiraEn === 'number' &&
        typeof dato.usuarioId === 'string'
      ) {
        return { accessToken: dato.accessToken, refreshToken: dato.refreshToken, expiraEn: dato.expiraEn, usuarioId: dato.usuarioId, correo: dato.correo ?? '' };
      }
      return null;
    } catch {
      return null;
    }
  },
  guardar(sesion: SesionNube): void {
    try {
      localStorage.setItem(CLAVE_STORAGE, JSON.stringify(sesion));
    } catch {
      // Sin almacenamiento disponible: la sesión dura solo mientras la app esté abierta.
    }
  },
  borrar(): void {
    try {
      localStorage.removeItem(CLAVE_STORAGE);
    } catch {
      // Nada que borrar.
    }
  },
};
