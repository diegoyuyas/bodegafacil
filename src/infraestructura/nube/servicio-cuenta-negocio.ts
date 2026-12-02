/**
 * Vende Fácil — Cuenta del negocio: lo que hace la pantalla «Cuenta del negocio»
 * ------------------------------------------------------------
 * Une el cliente de la nube con las funciones del servidor (ver supabase/001 y 003).
 * No toca la base local ni sincroniza datos: eso llega en las Etapas 3 y 4.
 */
import type { InfoNegocio, MiembroNegocio, RolNegocio } from '../../core/cuenta-negocio';
import { ClienteNube, ErrorNube } from './cliente-nube';

interface FilaMiNegocio {
  rol: RolNegocio;
  nombre: string;
  negocio: { id: string; nombre: string; codigo: string; multi_celular_hasta: string | null } | null;
}

interface FilaMiembro {
  usuario_id: string;
  nombre: string;
  rol: RolNegocio;
  activo: boolean;
}

interface RespuestaUnirse {
  ok: boolean;
  motivo?: string;
  negocio_id?: string;
  rol?: RolNegocio;
}

export class ServicioCuentaNegocio {
  constructor(private readonly nube: ClienteNube) {}

  haySesion(): boolean {
    return this.nube.sesionActual() !== null;
  }

  correoActual(): string {
    return this.nube.sesionActual()?.correo ?? '';
  }

  usuarioActualId(): string | null {
    return this.nube.sesionActual()?.usuarioId ?? null;
  }

  async ingresar(correo: string, clave: string): Promise<void> {
    await this.nube.ingresar(correo, clave);
  }

  async cerrarSesion(): Promise<void> {
    await this.nube.cerrarSesion();
  }

  /** Crea la cuenta (o, si ya existía con esa misma contraseña, entra) y crea el negocio. */
  async crearNegocioNuevo(datos: { correo: string; clave: string; nombreNegocio: string; miNombre: string }): Promise<InfoNegocio> {
    await this.registrarOIngresar(datos.correo, datos.clave);
    try {
      await this.nube.rpc<string>('crear_negocio', { p_nombre: datos.nombreNegocio.trim(), p_mi_nombre: datos.miNombre.trim() });
    } catch (error) {
      // Mejor no dejar una sesión abierta sin negocio: se reintenta limpio.
      await this.nube.cerrarSesion();
      throw error;
    }
    return this.exigirNegocio();
  }

  /** Crea la cuenta del trabajador (o entra si ya existía) y la une al negocio con el código de invitación. */
  async unirseConInvitacion(datos: { correo: string; clave: string; miNombre: string; codigoInvitacion: string }): Promise<InfoNegocio> {
    await this.registrarOIngresar(datos.correo, datos.clave);
    try {
      const resultado = await this.nube.rpc<RespuestaUnirse>('unirse_con_codigo', {
        p_codigo: datos.codigoInvitacion,
        p_nombre: datos.miNombre.trim(),
      });
      if (!resultado.ok) {
        throw new ErrorNube(resultado.motivo ?? 'codigo_invalido', 'No se pudo usar el código de invitación.');
      }
    } catch (error) {
      await this.nube.cerrarSesion();
      throw error;
    }
    return this.exigirNegocio();
  }

  /** El negocio al que pertenece la persona que tiene la sesión abierta, o null si no pertenece a ninguno activo. */
  async miNegocio(): Promise<InfoNegocio | null> {
    const usuarioId = this.usuarioActualId();
    if (!usuarioId) throw new ErrorNube('sin_sesion', 'No hay sesión iniciada.');
    const filas = await this.nube.seleccionar<FilaMiNegocio>(
      'miembro_negocio',
      `select=rol,nombre,negocio(id,nombre,codigo,multi_celular_hasta)&usuario_id=eq.${encodeURIComponent(usuarioId)}&activo=eq.true&order=creado_en.asc&limit=1`,
    );
    const fila = filas[0];
    if (!fila || !fila.negocio) return null;
    return {
      negocioId: fila.negocio.id,
      nombreNegocio: fila.negocio.nombre,
      codigoNegocio: fila.negocio.codigo,
      multiCelularHasta: fila.negocio.multi_celular_hasta,
      miRol: fila.rol,
      miNombre: fila.nombre,
    };
  }

  async listarMiembros(negocioId: string): Promise<MiembroNegocio[]> {
    const filas = await this.nube.seleccionar<FilaMiembro>(
      'miembro_negocio',
      `select=usuario_id,nombre,rol,activo&negocio_id=eq.${encodeURIComponent(negocioId)}&order=creado_en.asc`,
    );
    return filas.map((f) => ({ usuarioId: f.usuario_id, nombre: f.nombre, rol: f.rol, activo: f.activo }));
  }

  /** Devuelve el código de invitación en claro: es la ÚNICA vez que se puede ver. */
  async crearInvitacion(negocioId: string, rol: RolNegocio, dias: number): Promise<string> {
    return this.nube.rpc<string>('crear_invitacion', { p_negocio: negocioId, p_rol: rol, p_dias: dias });
  }

  async cambiarMiembro(negocioId: string, usuarioId: string, cambios: { rol?: RolNegocio; activo?: boolean }): Promise<void> {
    const filas = await this.nube.actualizar(
      'miembro_negocio',
      `negocio_id=eq.${encodeURIComponent(negocioId)}&usuario_id=eq.${encodeURIComponent(usuarioId)}`,
      cambios,
    );
    if (filas === 0) throw new ErrorNube('sin_cambios', 'No se pudo hacer el cambio. Solo un administrador puede hacerlo.');
  }

  private async registrarOIngresar(correo: string, clave: string): Promise<void> {
    try {
      await this.nube.registrar(correo, clave);
    } catch (error) {
      // Si el intento anterior se cortó a medias, la cuenta ya existe: se entra con la misma contraseña.
      if (error instanceof ErrorNube && (error.codigo === 'user_already_exists' || error.codigo === 'email_exists')) {
        await this.nube.ingresar(correo, clave);
        return;
      }
      throw error;
    }
  }

  private async exigirNegocio(): Promise<InfoNegocio> {
    const info = await this.miNegocio();
    if (!info) throw new ErrorNube('sin_negocio', 'La cuenta quedó creada, pero no se encontró el negocio.');
    return info;
  }
}
