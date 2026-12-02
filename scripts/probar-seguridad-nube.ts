/**
 * Etapa 2b: revisiones de seguridad sobre el código y el SQL (solo leen archivos).
 *  - Ninguna clave secreta dentro de la app; la clave de la app es la pública.
 *  - La sesión de la nube no se guarda en la base SQLite (que viaja en los respaldos).
 *  - Cada tabla de Supabase tiene RLS activado.
 *  - La cuenta en la nube solo aparece en Más con el modo Nube, y el modo se cambia solo desde el panel oculto.
 * Uso: npx tsx scripts/probar-seguridad-nube.ts
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const raiz = path.join(__dirname, '..');
const leer = (relativa: string) => readFileSync(path.join(raiz, relativa), 'utf8');

function afirmar(condicion: boolean, mensaje: string): void {
  if (!condicion) throw new Error(`❌ Falló: ${mensaje}`);
  console.log(`✅ ${mensaje}`);
}

function archivos(carpeta: string, extensiones: string[]): string[] {
  const salida: string[] = [];
  for (const nombre of readdirSync(carpeta)) {
    const completa = path.join(carpeta, nombre);
    if (statSync(completa).isDirectory()) salida.push(...archivos(completa, extensiones));
    else if (extensiones.some((e) => nombre.endsWith(e))) salida.push(completa);
  }
  return salida;
}

// ---- Claves
const codigoApp = archivos(path.join(raiz, 'src'), ['.ts', '.tsx']).map((a) => readFileSync(a, 'utf8')).join('\n');
afirmar(!/sb_secret_[A-Za-z0-9_-]{10,}/.test(codigoApp), 'No hay ninguna clave «sb_secret_» dentro del código de la app');
afirmar(!/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\./.test(codigoApp), 'No hay ningún token JWT escrito dentro del código de la app');
const config = leer('src/infraestructura/nube/config-nube.ts');
afirmar(/claveAnon:\s*'sb_publishable_[A-Za-z0-9_-]+'/.test(config), 'La clave que lleva la app es la pública (sb_publishable_…)');
afirmar(/url:\s*'https:\/\/[a-z0-9]+\.supabase\.co'/.test(config), 'La URL del servidor es https y no lleva barra final');

// ---- Dónde vive la sesión
const sinComentarios = (texto: string) => texto.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const sesion = sinComentarios(leer('src/infraestructura/nube/sesion-nube.ts'));
afirmar(sesion.includes('localStorage') && !sesion.includes('configuracion') && !sesion.includes('contenedor'), 'La sesión de la nube va en localStorage, no en la base SQLite de los respaldos');
const cliente = leer('src/infraestructura/nube/cliente-nube.ts');
afirmar(!/console\.(log|info|debug)\(/.test(cliente), 'El cliente de la nube no escribe tokens ni contraseñas en la consola');

// ---- Más y panel oculto
const mas = leer('src/app/mas/page.tsx');
const bloqueOpciones = mas.slice(mas.indexOf('const OPCIONES: Opcion[] = ['), mas.indexOf('const OPCION_REIMPRIMIR'));
afirmar(!bloqueOpciones.includes('/mas/cuenta-negocio'), 'Cuenta del negocio no está en la lista fija de Más');
afirmar(mas.includes('mostrarCuentaNegocio ? [OPCION_CUENTA_NEGOCIO]') && mas.includes("leerModoDatos(contenedor.configuracion) === 'nube'"), 'Cuenta del negocio solo aparece en Más con el modo Nube');
const admin = leer('src/app/admin/page.tsx');
afirmar(admin.includes('<SeccionModoDatos contenedor={contenedor} />'), 'El modo de datos se cambia desde el panel oculto de administrador');
const configuracion = leer('src/app/mas/configuracion/page.tsx');
afirmar(!configuracion.includes('modo_datos') && !configuracion.includes('SeccionModoDatos'), 'Configuración no ofrece cambiar el modo de datos');
const pagina = leer('src/app/mas/cuenta-negocio/page.tsx');
afirmar(pagina.includes('correoParaMostrar'), 'La pantalla no muestra el correo interno de los trabajadores');
afirmar(existsSync(path.join(raiz, 'src/app/mas/cuenta-negocio/layout.tsx')) && leer('src/app/mas/cuenta-negocio/layout.tsx').includes('ProtegerPantalla'), 'La pantalla está protegida con el mismo permiso que Configuración');

// ---- SQL de Supabase: RLS en todas las tablas
// La carpeta `supabase` es opcional en tu PC (el SQL se ejecuta en el panel de Supabase). Si no está, se avisa y se omite.
const carpetaSql = path.join(raiz, 'supabase');
if (!existsSync(carpetaSql) || !existsSync(path.join(carpetaSql, '001_base_seguridad.sql'))) {
  console.log('⚠️  Se omiten las revisiones del SQL: falta la carpeta «supabase» con 001_base_seguridad.sql (cópiala al proyecto para revisarlas).');
} else {
  const sqlFiles = readdirSync(carpetaSql).filter((n) => /^\d{3}_.*\.sql$/.test(n) && !n.includes('prueba'));
  const sql = sqlFiles.map((n) => readFileSync(path.join(carpetaSql, n), 'utf8')).join('\n');
  const tablas = [...sql.matchAll(/create table if not exists public\.(\w+)/g)].map((m) => m[1] ?? '').filter(Boolean);
  afirmar(tablas.length >= 8, `El SQL crea ${tablas.length} tablas (cuentas, invitaciones, producto, categoria, cliente, proveedor…)`);
  // RLS puede activarse tabla por tabla o dentro de un bucle «foreach t in array array['a','b'] loop … end loop» (005).
  const conRlsEnBucle = new Set<string>();
  for (const bucle of sql.matchAll(/foreach\s+t\s+in\s+array\s+array\[([^\]]+)\]\s+loop([\s\S]*?)end loop/gi)) {
    if (/enable row level security/i.test(bucle[2] ?? '')) {
      for (const nombre of (bucle[1] ?? '').matchAll(/'(\w+)'/g)) conRlsEnBucle.add(nombre[1] ?? '');
    }
  }
  for (const tabla of tablas) {
    const directo = new RegExp(`alter table public\\.${tabla}\\s+enable row level security`, 'i').test(sql);
    afirmar(directo || conRlsEnBucle.has(tabla), `La tabla ${tabla} tiene RLS activado`);
  }
  afirmar(!/grant\s+[^;]*\bto\s+anon\b/i.test(sql), 'El SQL no da permisos a «anon» (sin sesión)');
}
afirmar(!/service_role\w*\s*[:=]\s*['"`]/i.test(codigoApp), 'No hay ninguna clave service_role asignada en la app (solo se menciona en avisos de «nunca ponerla»)');

console.log('\n🎉 Revisiones de seguridad de la nube: todo bien.');
