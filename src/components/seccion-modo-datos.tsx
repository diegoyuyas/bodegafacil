'use client';

import { useState } from 'react';
import { Boton } from '@/components/ui/boton';
import { Mensaje } from '@/components/ui/mensaje';
import { guardarModoDatos, leerModoDatos, type ModoDatos } from '@/core/modo-datos';
import { obtenerClienteNube } from '@/infraestructura/nube/config-nube';
import type { ContenedorRepositorios } from '@/infraestructura/sqlite/contenedor';

const ETIQUETA: Record<ModoDatos, string> = { local: 'Local', nube: 'Nube' };

/**
 * Sección del panel oculto de administrador: elegir el «Modo de datos» de ESTE celular.
 *  - Local: como siempre, sin cuenta ni conexión.
 *  - Nube: aparece Más → Cuenta del negocio (crear negocio, invitar trabajadores).
 * Por ahora (Etapa 2b) la nube NO sincroniza productos ni ventas; eso llega en las Etapas 3 y 4.
 */
export function SeccionModoDatos({ contenedor }: { contenedor: ContenedorRepositorios }) {
  const [modo, setModo] = useState<ModoDatos>(() => leerModoDatos(contenedor.configuracion));
  const [mensaje, setMensaje] = useState<string | null>(null);
  const [guardando, setGuardando] = useState(false);

  async function cambiar(nuevo: ModoDatos) {
    if (nuevo === modo || guardando) return;
    const pregunta =
      nuevo === 'nube'
        ? 'Activar el modo Nube en este celular?\n\nAparecerá Más → Cuenta del negocio. Por ahora solo maneja la cuenta y los trabajadores: los productos y ventas NO se sincronizan todavía.'
        : 'Volver al modo Local?\n\nSe cierra la sesión de la nube en este celular. Tus datos de la tienda no se tocan.';
    if (!window.confirm(pregunta)) return;
    setGuardando(true);
    setMensaje(null);
    try {
      if (nuevo === 'local') await obtenerClienteNube().cerrarSesion();
      guardarModoDatos(contenedor.configuracion, nuevo);
      await contenedor.persistir();
      setModo(nuevo);
      setMensaje(nuevo === 'nube' ? 'Modo Nube activado. Entra a Más → Cuenta del negocio.' : 'Modo Local activado.');
    } catch {
      setMensaje('No se pudo guardar el cambio. Inténtalo de nuevo.');
    } finally {
      setGuardando(false);
    }
  }

  return (
    <section className="mt-6 rounded-xl border border-linea p-4">
      <p className="text-sm font-semibold text-bodega-oscuro">Modo de datos de este celular</p>
      <p className="mt-1 text-xs text-tinta-suave">
        Local: todo queda solo en este celular (como siempre). Nube: permite crear la cuenta del negocio e invitar
        trabajadores.
      </p>
      <div className="mt-3 flex gap-2" role="radiogroup" aria-label="Modo de datos">
        {(['local', 'nube'] as const).map((opcion) => (
          <Boton
            key={opcion}
            role="radio"
            aria-checked={modo === opcion}
            variante={modo === opcion ? 'principal' : 'secundario'}
            disabled={guardando}
            onClick={() => void cambiar(opcion)}
          >
            {ETIQUETA[opcion]}
          </Boton>
        ))}
      </div>
      {mensaje && <Mensaje className="mt-3">{mensaje}</Mensaje>}
    </section>
  );
}
