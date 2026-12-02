'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { usarContenedor } from '@/hooks/usar-contenedor';
import { usarAvisos } from '@/components/proveedor-avisos';
import { CampoClave } from '@/components/campo-clave';
import { Boton } from '@/components/ui/boton';
import { CampoTexto } from '@/components/ui/campo-texto';
import { IconoWhatsApp } from '@/components/ui/iconos';
import { Mensaje } from '@/components/ui/mensaje';
import { Tarjeta } from '@/components/ui/tarjeta';
import {
  ETIQUETA_ROL,
  correoParaMostrar,
  MAXIMO_CARACTERES_NOMBRE_NEGOCIO,
  MAXIMO_CARACTERES_NOMBRE_PERSONA,
  LARGO_CODIGO_INVITACION,
  describirVigencia,
  esCorreo,
  formatearCodigoInvitacion,
  mensajeInvitacion,
  normalizarCodigoInvitacion,
  normalizarCodigoNegocio,
  resolverCorreo,
  traducirErrorNube,
  validarClaveNube,
  validarNombre,
  type InfoNegocio,
  type MiembroNegocio,
  type RolNegocio,
} from '@/core/cuenta-negocio';
import { leerModoDatos } from '@/core/modo-datos';
import { textoEstadoSincronizacion } from '@/core/sincronizacion-catalogo';
import { ErrorNube } from '@/infraestructura/nube/cliente-nube';
import { obtenerClienteNube } from '@/infraestructura/nube/config-nube';
import { sincronizarAhora } from '@/infraestructura/nube/ejecutor-sincronizacion';
import { obtenerEstadoSincronizacion, suscribirEstadoSincronizacion } from '@/infraestructura/nube/estado-sincronizacion';
import { ServicioCuentaNegocio } from '@/infraestructura/nube/servicio-cuenta-negocio';
import { SincronizadorCatalogo, contarPendientes } from '@/infraestructura/nube/sincronizador-catalogo';

type Pestana = 'ingresar' | 'crear' | 'unirme';
type Fase = 'cargando' | 'local' | 'sin-sesion' | 'con-sesion';

const PESTANAS: { valor: Pestana; texto: string }[] = [
  { valor: 'ingresar', texto: 'Ingresar' },
  { valor: 'crear', texto: 'Crear negocio' },
  { valor: 'unirme', texto: 'Unirme con código' },
];

/**
 * Más → Cuenta del negocio (solo con el modo Nube activado en el panel oculto).
 * Crear el negocio, ingresar, unirse con un código de invitación, invitar trabajadores y administrar
 * quién entra. Todavía NO sincroniza productos ni ventas (Etapas 3 y 4).
 */
export default function PaginaCuentaNegocio() {
  const { contenedor, cargando, error: errorContenedor } = usarContenedor();
  const { avisar } = usarAvisos();
  const servicio = useMemo(() => new ServicioCuentaNegocio(obtenerClienteNube()), []);

  const [fase, setFase] = useState<Fase>('cargando');
  const [info, setInfo] = useState<InfoNegocio | null>(null);
  const [miembros, setMiembros] = useState<MiembroNegocio[]>([]);
  const [errorCarga, setErrorCarga] = useState<string | null>(null);
  const [pestana, setPestana] = useState<Pestana>('ingresar');
  const [ocupado, setOcupado] = useState(false);
  const [mensajeError, setMensajeError] = useState<string | null>(null);

  const [identificador, setIdentificador] = useState('');
  const [codigoNegocio, setCodigoNegocio] = useState('');
  const [clave, setClave] = useState('');
  const [claveRepetida, setClaveRepetida] = useState('');
  const [nombreNegocio, setNombreNegocio] = useState('');
  const [miNombre, setMiNombre] = useState('');
  const [codigoInvitacion, setCodigoInvitacion] = useState('');

  const [rolInvitacion, setRolInvitacion] = useState<RolNegocio>('estandar');
  const [diasInvitacion, setDiasInvitacion] = useState('7');
  const [invitacion, setInvitacion] = useState<{ codigo: string; dias: number } | null>(null);
  const [estadoSync, setEstadoSync] = useState(obtenerEstadoSincronizacion);

  useEffect(() => suscribirEstadoSincronizacion(() => setEstadoSync(obtenerEstadoSincronizacion())), []);

  const cargarCuenta = useCallback(async () => {
    setErrorCarga(null);
    if (!servicio.haySesion()) {
      setFase('sin-sesion');
      return;
    }
    setFase('con-sesion');
    try {
      const negocio = await servicio.miNegocio();
      setInfo(negocio);
      setMiembros(negocio && negocio.miRol === 'administrador' ? await servicio.listarMiembros(negocio.negocioId) : []);
    } catch (error) {
      if (error instanceof ErrorNube && (error.codigo === 'sesion_vencida' || error.codigo === 'sin_sesion')) {
        setFase('sin-sesion');
        setErrorCarga(traducirErrorNube(error));
        return;
      }
      setInfo(null);
      setErrorCarga(error instanceof ErrorNube ? traducirErrorNube(error) : 'No se pudo cargar la cuenta.');
    }
  }, [servicio]);

  useEffect(() => {
    if (!contenedor) return;
    if (leerModoDatos(contenedor.configuracion) !== 'nube') {
      setFase('local');
      return;
    }
    void cargarCuenta();
  }, [contenedor, cargarCuenta]);

  /** Corre una acción contra la nube mostrando «ocupado» y el error en claro si falla. */
  async function ejecutar(accion: () => Promise<void>) {
    setMensajeError(null);
    setOcupado(true);
    try {
      await accion();
    } catch (error) {
      setMensajeError(error instanceof ErrorNube ? traducirErrorNube(error) : 'Algo salió mal. Inténtalo de nuevo.');
    } finally {
      setOcupado(false);
    }
  }

  function limpiarFormularios() {
    setClave('');
    setClaveRepetida('');
    setCodigoInvitacion('');
    setMensajeError(null);
  }

  function cambiarPestana(valor: Pestana) {
    setPestana(valor);
    setMensajeError(null);
  }

  function ingresar() {
    const resolucion = resolverCorreo(identificador, codigoNegocio);
    if (!resolucion.ok) return setMensajeError(resolucion.error);
    if (!clave) return setMensajeError('Escribe tu contraseña.');
    void ejecutar(async () => {
      await servicio.ingresar(resolucion.correo, clave);
      limpiarFormularios();
      await cargarCuenta();
      avisar('Sesión iniciada');
    });
  }

  function crearNegocio() {
    const correo = identificador.trim().toLowerCase();
    const error =
      validarNombre(nombreNegocio, 'el nombre del negocio', MAXIMO_CARACTERES_NOMBRE_NEGOCIO) ??
      validarNombre(miNombre, 'tu nombre', MAXIMO_CARACTERES_NOMBRE_PERSONA) ??
      (esCorreo(correo) ? null : 'Para crear el negocio usa un correo real: lo necesitarás para ingresar.') ??
      validarClaveNube(clave) ??
      (clave === claveRepetida ? null : 'Las dos contraseñas no coinciden.');
    if (error) return setMensajeError(error);
    void ejecutar(async () => {
      await servicio.crearNegocioNuevo({ correo, clave, nombreNegocio, miNombre });
      limpiarFormularios();
      await cargarCuenta();
      avisar('Negocio creado');
    });
  }

  function unirme() {
    const resolucion = resolverCorreo(identificador, codigoNegocio);
    if (!resolucion.ok) return setMensajeError(resolucion.error);
    const codigo = normalizarCodigoInvitacion(codigoInvitacion);
    const error =
      (codigo.length === LARGO_CODIGO_INVITACION ? null : 'Escribe el código de invitación completo (12 caracteres).') ??
      validarNombre(miNombre, 'tu nombre', MAXIMO_CARACTERES_NOMBRE_PERSONA) ??
      validarClaveNube(clave) ??
      (clave === claveRepetida ? null : 'Las dos contraseñas no coinciden.');
    if (error) return setMensajeError(error);
    void ejecutar(async () => {
      await servicio.unirseConInvitacion({ correo: resolucion.correo, clave, miNombre, codigoInvitacion: codigo });
      limpiarFormularios();
      await cargarCuenta();
      avisar('Te uniste al negocio');
    });
  }

  function cerrarSesion() {
    if (!window.confirm('¿Cerrar la sesión en este celular?\n\nTus datos de la tienda no se tocan.')) return;
    void ejecutar(async () => {
      await servicio.cerrarSesion();
      setInfo(null);
      setMiembros([]);
      setInvitacion(null);
      setFase('sin-sesion');
    });
  }

  function crearInvitacion() {
    if (!info) return;
    const dias = Number(diasInvitacion);
    if (!Number.isInteger(dias) || dias < 1 || dias > 30) return setMensajeError('Los días de la invitación deben estar entre 1 y 30.');
    void ejecutar(async () => {
      const codigo = await servicio.crearInvitacion(info.negocioId, rolInvitacion, dias);
      setInvitacion({ codigo, dias });
    });
  }

  function cambiarMiembro(miembro: MiembroNegocio, cambios: { rol?: RolNegocio; activo?: boolean }, confirmacion: string) {
    if (!info || !window.confirm(confirmacion)) return;
    void ejecutar(async () => {
      await servicio.cambiarMiembro(info.negocioId, miembro.usuarioId, cambios);
      setMiembros(await servicio.listarMiembros(info.negocioId));
      avisar('Cambio guardado');
    });
  }

  function sincronizarYa() {
    if (!contenedor) return;
    void ejecutar(async () => {
      await sincronizarAhora(contenedor);
      const estado = obtenerEstadoSincronizacion();
      if (estado.fase === 'error') setMensajeError(estado.mensaje ?? 'No se pudo sincronizar.');
      else avisar('Sincronizado');
    });
  }

  /** «Subir mis datos a la nube»: copia el catálogo de ESTE celular a la nube (para el primer celular del negocio). */
  function subirMisDatos(puedeSubir: boolean) {
    if (!contenedor || !info) return;
    if (!puedeSubir) return setMensajeError('Primero hace falta que el multi-celular esté activo para este negocio.');
    void ejecutar(async () => {
      const motor = new SincronizadorCatalogo(contenedor.bd, obtenerClienteNube(), info.negocioId, { puedeSubir: true });
      const hayDatos = await motor.nubeTieneDatos();
      const pregunta = hayDatos
        ? 'La nube YA tiene datos de este negocio.\n\nSi este celular también tiene los suyos, se pueden DUPLICAR. Úsalo solo en el primer celular del negocio.\n\n¿Subir de todos modos?'
        : 'Se copiarán a la nube las categorías, productos, clientes y proveedores de este celular, y todas sus ventas, compras, kardex, caja y fiados. El stock de cada producto se sube como «inventario inicial».\n\n¿Subir mis datos?';
      if (!window.confirm(pregunta)) return;
      await sincronizarAhora(contenedor, { subirTodo: true });
      const estado = obtenerEstadoSincronizacion();
      if (estado.fase === 'error') setMensajeError(estado.mensaje ?? 'No se pudo subir.');
      else avisar('Datos subidos a la nube');
    });
  }

  async function copiar(texto: string, aviso: string) {
    try {
      await navigator.clipboard.writeText(texto);
      avisar(aviso);
    } catch {
      setMensajeError('No se pudo copiar. Escríbelo a mano.');
    }
  }

  function textoInvitacion(): string {
    if (!info || !invitacion) return '';
    return mensajeInvitacion({
      nombreNegocio: info.nombreNegocio,
      codigoNegocio: info.codigoNegocio,
      codigoInvitacion: invitacion.codigo,
      dias: invitacion.dias,
    });
  }

  const encabezado = (
    <header className="flex items-center gap-3">
      <Link href="/mas" className="text-xl text-tinta-suave" aria-label="Volver a Más">
        ←
      </Link>
      <h1 className="text-lg font-extrabold text-bodega-oscuro">Cuenta del negocio</h1>
    </header>
  );

  if (cargando || fase === 'cargando') {
    return (
      <div className="mx-auto flex min-h-dvh max-w-app flex-col px-5 pb-24 pt-6">
        {encabezado}
        <p className="mt-6 text-sm text-tinta-suave">{errorContenedor ? 'No se pudo abrir la base de datos.' : 'Cargando…'}</p>
      </div>
    );
  }

  if (fase === 'local') {
    return (
      <div className="mx-auto flex min-h-dvh max-w-app flex-col px-5 pb-24 pt-6">
        {encabezado}
        <Mensaje tipo="info" className="mt-6">
          Este celular está en modo Local: todo queda solo aquí, sin cuenta ni internet. La cuenta del negocio en la nube
          la activa Vende Fácil cuando la necesites.
        </Mensaje>
      </div>
    );
  }

  const esAdministrador = info?.miRol === 'administrador';
  const vigencia = info ? describirVigencia(info.multiCelularHasta, new Date()) : null;
  const yo = servicio.usuarioActualId();
  const pedirCodigoNegocio = !identificador.includes('@');

  return (
    <div className="mx-auto flex min-h-dvh max-w-app flex-col px-5 pb-24 pt-6">
      {encabezado}

      {fase === 'sin-sesion' && (
        <section className="mt-6">
          {errorCarga && <Mensaje tipo="aviso" className="mb-4">{errorCarga}</Mensaje>}
          <div className="flex gap-2" role="tablist" aria-label="Qué quieres hacer">
            {PESTANAS.map((p) => (
              <button
                key={p.valor}
                type="button"
                role="tab"
                aria-selected={pestana === p.valor}
                onClick={() => cambiarPestana(p.valor)}
                className={`h-11 flex-1 rounded-xl border px-1 text-xs font-semibold ${
                  pestana === p.valor ? 'border-bodega bg-bodega text-white' : 'border-bodega text-bodega-oscuro'
                }`}
              >
                {p.texto}
              </button>
            ))}
          </div>

          <div className="mt-5 flex flex-col gap-3">
            {pestana === 'crear' && (
              <>
                <CampoTexto label="Nombre del negocio" value={nombreNegocio} onChange={(e) => setNombreNegocio(e.target.value)} maxLength={MAXIMO_CARACTERES_NOMBRE_NEGOCIO} />
                <CampoTexto label="Tu nombre" value={miNombre} onChange={(e) => setMiNombre(e.target.value)} maxLength={MAXIMO_CARACTERES_NOMBRE_PERSONA} />
              </>
            )}
            {pestana === 'unirme' && (
              <CampoTexto
                label="Código de invitación"
                ayuda="Te lo da el administrador del negocio. Sirve una sola vez."
                value={formatearCodigoInvitacion(codigoInvitacion)}
                onChange={(e) => setCodigoInvitacion(normalizarCodigoInvitacion(e.target.value))}
                autoCapitalize="characters"
                autoCorrect="off"
              />
            )}

            <CampoTexto
              label={pestana === 'crear' ? 'Tu correo' : 'Usuario o correo'}
              ayuda={pestana === 'crear' ? 'Con este correo ingresarás siempre.' : undefined}
              value={identificador}
              onChange={(e) => setIdentificador(e.target.value)}
              autoCapitalize="none"
              autoCorrect="off"
              inputMode={pestana === 'crear' ? 'email' : 'text'}
            />
            {pestana !== 'crear' && pedirCodigoNegocio && (
              <CampoTexto
                label="Código del negocio"
                ayuda="6 caracteres. Está en la pantalla «Cuenta del negocio» del administrador."
                value={codigoNegocio}
                onChange={(e) => setCodigoNegocio(normalizarCodigoNegocio(e.target.value))}
                autoCapitalize="characters"
                autoCorrect="off"
              />
            )}
            {pestana === 'unirme' && (
              <CampoTexto label="Tu nombre" value={miNombre} onChange={(e) => setMiNombre(e.target.value)} maxLength={MAXIMO_CARACTERES_NOMBRE_PERSONA} />
            )}

            <div>
              <p className="mb-1 text-xs font-semibold text-tinta/70">Contraseña</p>
              <CampoClave
                valor={clave}
                onChange={setClave}
                etiquetaAccesible="Contraseña"
                placeholder={pestana === 'ingresar' ? undefined : 'Mínimo 8 caracteres'}
                onEnter={pestana === 'ingresar' ? ingresar : undefined}
              />
            </div>
            {pestana !== 'ingresar' && (
              <div>
                <p className="mb-1 text-xs font-semibold text-tinta/70">Repite la contraseña</p>
                <CampoClave valor={claveRepetida} onChange={setClaveRepetida} etiquetaAccesible="Repite la contraseña" />
              </div>
            )}

            {mensajeError && <Mensaje tipo="error">{mensajeError}</Mensaje>}
            <Boton disabled={ocupado} onClick={pestana === 'ingresar' ? ingresar : pestana === 'crear' ? crearNegocio : unirme}>
              {ocupado ? 'Un momento…' : pestana === 'ingresar' ? 'Ingresar' : pestana === 'crear' ? 'Crear negocio' : 'Unirme al negocio'}
            </Boton>
            {pestana !== 'ingresar' && (
              <p className="text-xs text-tinta-suave">
                Guarda bien tu contraseña: por ahora no se puede recuperar sola. Si la olvidas, el administrador te da una invitación nueva.
              </p>
            )}
          </div>
        </section>
      )}

      {fase === 'con-sesion' && (
        <section className="mt-6 flex flex-col gap-4">
          {errorCarga && (
            <>
              <Mensaje tipo="error">{errorCarga}</Mensaje>
              <Boton variante="secundario" disabled={ocupado} onClick={() => void cargarCuenta()}>
                Reintentar
              </Boton>
            </>
          )}

          {!info && !errorCarga && (
            <Tarjeta tono="alerta">
              <p className="text-sm font-semibold text-tinta">Esta cuenta no pertenece a ningún negocio activo.</p>
              <p className="mt-1 text-xs text-tinta-suave">Cierra la sesión y entra con otra cuenta, o pide una invitación nueva al administrador.</p>
            </Tarjeta>
          )}

          {info && vigencia && (
            <>
              <Tarjeta tono={vigencia.vigente ? 'ok' : 'alerta'}>
                <p className="text-lg font-extrabold text-bodega-oscuro">{info.nombreNegocio}</p>
                <p className="mt-1 text-sm text-tinta">
                  {info.miNombre} · {ETIQUETA_ROL[info.miRol]}
                </p>
                <div className="mt-3 flex items-center justify-between gap-3 rounded-lg bg-white/60 px-3 py-2">
                  <div>
                    <p className="text-xs text-tinta-suave">Código del negocio</p>
                    <p className="text-xl font-extrabold tracking-widest text-tinta">{info.codigoNegocio}</p>
                  </div>
                  <Boton variante="suave" tamano="chico" anchoCompleto={false} onClick={() => void copiar(info.codigoNegocio, 'Código copiado')}>
                    Copiar
                  </Boton>
                </div>
                <p className="mt-3 text-sm text-tinta">{vigencia.texto}</p>
              </Tarjeta>

              <Tarjeta>
                <p className="text-sm font-semibold text-bodega-oscuro">Sincronización</p>
                <p className="mt-1 text-sm text-tinta">
                  {textoEstadoSincronizacion(
                    estadoSync.fase,
                    contenedor ? contarPendientes(contenedor.bd) : 0,
                    estadoSync.ultimaOk,
                    estadoSync.mensaje,
                  )}
                </p>
                {estadoSync.avisos.slice(0, 3).map((aviso) => (
                  <p key={aviso} className="mt-1 text-xs text-alerta">
                    {aviso}
                  </p>
                ))}
                <p className="mt-2 text-xs text-tinta-suave">
                  Se comparten categorías, productos, clientes, proveedores, ventas, compras, kardex, caja (una sola para todos los celulares) y fiados.
                </p>
                <div className="mt-3 flex flex-col gap-2">
                  <Boton variante="secundario" disabled={ocupado || estadoSync.fase === 'sincronizando'} onClick={sincronizarYa}>
                    {estadoSync.fase === 'sincronizando' ? 'Sincronizando…' : 'Sincronizar ahora'}
                  </Boton>
                  {esAdministrador && (
                    <Boton variante="secundario" disabled={ocupado || estadoSync.fase === 'sincronizando'} onClick={() => subirMisDatos(vigencia.vigente)}>
                      Subir mis datos a la nube
                    </Boton>
                  )}
                </div>
              </Tarjeta>

              {mensajeError && <Mensaje tipo="error">{mensajeError}</Mensaje>}

              {esAdministrador && (
                <>
                  <Tarjeta>
                    <p className="text-sm font-semibold text-bodega-oscuro">Invitar a una persona</p>
                    <p className="mt-1 text-xs text-tinta-suave">Crea un código de un solo uso y envíaselo. La persona se une desde su celular.</p>
                    <div className="mt-3 flex gap-2" role="radiogroup" aria-label="Rol de la persona invitada">
                      {(['estandar', 'administrador'] as const).map((rol) => (
                        <Boton
                          key={rol}
                          role="radio"
                          aria-checked={rolInvitacion === rol}
                          tamano="chico"
                          variante={rolInvitacion === rol ? 'principal' : 'secundario'}
                          onClick={() => setRolInvitacion(rol)}
                        >
                          {ETIQUETA_ROL[rol]}
                        </Boton>
                      ))}
                    </div>
                    <CampoTexto
                      className="mt-3"
                      label="Días para usar el código (1 a 30)"
                      inputMode="numeric"
                      value={diasInvitacion}
                      onChange={(e) => setDiasInvitacion(e.target.value.replace(/\D/g, '').slice(0, 2))}
                    />
                    <Boton className="mt-3" disabled={ocupado} onClick={crearInvitacion}>
                      {ocupado ? 'Un momento…' : 'Crear invitación'}
                    </Boton>

                    {invitacion && (
                      <div className="mt-4 rounded-xl border border-dashed border-bodega p-3">
                        <p className="text-center text-2xl font-extrabold tracking-wider text-tinta">{invitacion.codigo}</p>
                        <p className="mt-1 text-center text-xs text-tinta-suave">
                          Un solo uso · vence en {invitacion.dias} {invitacion.dias === 1 ? 'día' : 'días'} · no se puede volver a ver
                        </p>
                        <div className="mt-3 flex gap-2">
                          <Boton variante="secundario" tamano="chico" onClick={() => void copiar(textoInvitacion(), 'Invitación copiada')}>
                            Copiar mensaje
                          </Boton>
                          <Boton
                            tamano="chico"
                            onClick={() => window.open(`https://wa.me/?text=${encodeURIComponent(textoInvitacion())}`, '_blank')}
                          >
                            <IconoWhatsApp tamano={16} className="mr-1.5" />
                            WhatsApp
                          </Boton>
                        </div>
                      </div>
                    )}
                  </Tarjeta>

                  <Tarjeta>
                    <p className="text-sm font-semibold text-bodega-oscuro">Personas del negocio ({miembros.length})</p>
                    <ul className="mt-2 divide-y divide-linea">
                      {miembros.map((m) => {
                        const soyYo = m.usuarioId === yo;
                        return (
                          <li key={m.usuarioId} className="py-3">
                            <p className="text-sm font-semibold text-tinta">
                              {m.nombre}
                              {soyYo ? ' (tú)' : ''}
                              {!m.activo && <span className="ml-2 rounded-full bg-alerta/10 px-2 py-0.5 text-xs text-alerta">Desactivado</span>}
                            </p>
                            <p className="text-xs text-tinta-suave">{ETIQUETA_ROL[m.rol]}</p>
                            {!soyYo && (
                              <div className="mt-2 flex gap-2">
                                <Boton
                                  variante="secundario"
                                  tamano="chico"
                                  disabled={ocupado}
                                  onClick={() =>
                                    cambiarMiembro(
                                      m,
                                      { rol: m.rol === 'administrador' ? 'estandar' : 'administrador' },
                                      m.rol === 'administrador' ? `¿Quitar el rol de administrador a ${m.nombre}?` : `¿Hacer administrador a ${m.nombre}? Podrá invitar y desactivar personas.`,
                                    )
                                  }
                                >
                                  {m.rol === 'administrador' ? 'Hacer trabajador' : 'Hacer administrador'}
                                </Boton>
                                <Boton
                                  variante={m.activo ? 'peligroso' : 'secundario'}
                                  tamano="chico"
                                  disabled={ocupado}
                                  onClick={() =>
                                    cambiarMiembro(
                                      m,
                                      { activo: !m.activo },
                                      m.activo ? `¿Desactivar a ${m.nombre}? Perderá el acceso al negocio de inmediato.` : `¿Volver a activar a ${m.nombre}?`,
                                    )
                                  }
                                >
                                  {m.activo ? 'Desactivar' : 'Activar'}
                                </Boton>
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </Tarjeta>
                </>
              )}
            </>
          )}

          <Boton variante="secundario" disabled={ocupado} onClick={cerrarSesion}>
            Cerrar sesión
          </Boton>
          <p className="text-center text-xs text-tinta-suave">Sesión: {correoParaMostrar(servicio.correoActual()) || '—'}</p>
        </section>
      )}
    </div>
  );
}
