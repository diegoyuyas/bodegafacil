import { ProtegerPantalla } from '@/components/proteger-pantalla';

/** Solo quien puede entrar a Configuración abre la cuenta del negocio en la nube. */
export default function Layout({ children }: { children: React.ReactNode }) {
  return <ProtegerPantalla permiso="configuracion">{children}</ProtegerPantalla>;
}
