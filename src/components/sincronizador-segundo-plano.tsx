'use client';

import { useEffect } from 'react';
import { usarContenedor } from '@/hooks/usar-contenedor';
import { sincronizarAhora } from '@/infraestructura/nube/ejecutor-sincronizacion';

/** Cada cuánto se sincroniza mientras la app sigue abierta. */
const INTERVALO_MS = 90 * 1000;
/** Espera tras abrir la app, para no competir con el arranque. */
const ESPERA_INICIAL_MS = 4 * 1000;

/**
 * Se monta una sola vez en layout.tsx. Mantiene al día el catálogo (productos, clientes, proveedores)
 * con la nube: al abrir la app, cada 90 segundos, cuando vuelve el internet y cuando la app vuelve a
 * primer plano. Si el celular está en modo Local o no hay sesión de la nube, no hace nada.
 * No muestra nada en pantalla: el estado se ve en Más → Cuenta del negocio.
 */
export function SincronizadorSegundoPlano() {
  const { contenedor } = usarContenedor();

  useEffect(() => {
    if (!contenedor) return;
    const lanzar = () => {
      if (document.visibilityState === 'visible') void sincronizarAhora(contenedor);
    };
    const primera = window.setTimeout(lanzar, ESPERA_INICIAL_MS);
    const intervalo = window.setInterval(lanzar, INTERVALO_MS);
    window.addEventListener('online', lanzar);
    document.addEventListener('visibilitychange', lanzar);
    return () => {
      window.clearTimeout(primera);
      window.clearInterval(intervalo);
      window.removeEventListener('online', lanzar);
      document.removeEventListener('visibilitychange', lanzar);
    };
  }, [contenedor]);

  return null;
}
