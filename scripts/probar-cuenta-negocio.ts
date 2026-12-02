/**
 * Etapa 2b: reglas puras de la cuenta del negocio (no necesita sql.js ni internet).
 * Uso: npx tsx scripts/probar-cuenta-negocio.ts
 */
import {
  DOMINIO_CORREO_INTERNO,
  armarCorreoInterno,
  correoParaMostrar,
  describirVigencia,
  esCorreo,
  formatearCodigoInvitacion,
  mensajeInvitacion,
  normalizarCodigoInvitacion,
  normalizarCodigoNegocio,
  normalizarUsuario,
  resolverCorreo,
  traducirErrorNube,
  validarClaveNube,
  validarNombre,
} from '../src/core/cuenta-negocio';

function afirmar(condicion: boolean, mensaje: string): void {
  if (!condicion) throw new Error(`❌ Falló: ${mensaje}`);
  console.log(`✅ ${mensaje}`);
}

// ---- Usuario y correo
afirmar(normalizarUsuario('  José Pérez!! ') === 'joseperez', 'El usuario se normaliza: sin tildes, espacios ni signos raros, en minúsculas');
afirmar(normalizarUsuario('Ana.M_2-x') === 'ana.m_2-x', 'El usuario conserva punto, guion y guion bajo');
afirmar(normalizarUsuario('a'.repeat(50)).length === 30, 'El usuario se corta en 30 caracteres');
afirmar(esCorreo('dueno@gmail.com') && !esCorreo('dueno') && !esCorreo('a@b') && !esCorreo('a b@c.com'), 'Reconoce qué es un correo y qué no');
afirmar(normalizarCodigoNegocio(' k7m-2qx9 ') === 'K7M2QX', 'El código del negocio se escribe en minúsculas o con guiones y se corrige solo (6 caracteres)');
afirmar(normalizarCodigoInvitacion('a1b2-c3d4 e5f6zz') === 'A1B2C3D4E5F6', 'El código de invitación se corrige solo (12 caracteres)');
afirmar(formatearCodigoInvitacion('a1b2c3') === 'A1B2-C3' && formatearCodigoInvitacion('a1b2c3d4e5f6') === 'A1B2-C3D4-E5F6', 'El código de invitación se muestra con guiones mientras se escribe');
afirmar(armarCorreoInterno('Dino', 'k7m2qx') === `dino.k7m2qx@${DOMINIO_CORREO_INTERNO}`, 'El correo interno del trabajador se arma con usuario + código del negocio');

afirmar(correoParaMostrar('dino.k7m2qx@vendefacil.app') === 'usuario de trabajador' && correoParaMostrar('ana@gmail.com') === 'ana@gmail.com', 'El correo interno del trabajador nunca se muestra; el correo real sí');

let r = resolverCorreo('Dueno@Gmail.com', '');
afirmar(r.ok && r.correo === 'dueno@gmail.com' && !r.esInterno, 'Un correo se usa tal cual (en minúsculas) y no pide código de negocio');
r = resolverCorreo('Dino', 'K7M2QX');
afirmar(r.ok && r.correo === `dino.k7m2qx@${DOMINIO_CORREO_INTERNO}` && r.esInterno, 'Un usuario con código de negocio genera su correo interno');
r = resolverCorreo('Dino', '');
afirmar(!r.ok, 'Un usuario sin código de negocio se rechaza');
r = resolverCorreo('di', 'K7M2QX');
afirmar(!r.ok, 'Un usuario de menos de 3 caracteres se rechaza');
r = resolverCorreo('   ', 'K7M2QX');
afirmar(!r.ok, 'Un usuario vacío se rechaza');
r = resolverCorreo('mal@correo', 'K7M2QX');
afirmar(!r.ok, 'Un correo mal escrito se rechaza');

// ---- Validaciones
afirmar(validarClaveNube('1234567') !== null && validarClaveNube('12345678') === null, 'La contraseña necesita al menos 8 caracteres');
afirmar(validarNombre('  ', 'el nombre del negocio', 80) !== null && validarNombre('Bodega', 'el nombre del negocio', 80) === null, 'El nombre no puede estar vacío');
afirmar(validarNombre('x'.repeat(81), 'el nombre del negocio', 80) !== null, 'El nombre tiene un máximo de letras');

// ---- Vigencia de multi-celular
const hoy = new Date('2026-11-28T12:00:00Z');
afirmar(!describirVigencia(null, hoy).vigente && describirVigencia(null, hoy).texto.includes('no está activado'), 'Sin fecha: multi-celular no está activado');
const v30 = describirVigencia('2026-12-28T12:00:00Z', hoy);
afirmar(v30.vigente && v30.diasRestantes === 30 && v30.texto.includes('quedan 30 días'), 'Con fecha futura: vigente y con los días que quedan');
afirmar(describirVigencia('2026-11-29T00:00:00Z', hoy).diasRestantes === 1 && describirVigencia('2026-11-29T00:00:00Z', hoy).texto.includes('queda 1 día'), 'Con menos de un día: «queda 1 día»');
const vencido = describirVigencia('2026-11-01T12:00:00Z', hoy);
afirmar(!vencido.vigente && vencido.texto.includes('venció'), 'Con fecha pasada: vencido');
afirmar(!describirVigencia('no-es-fecha', hoy).vigente, 'Una fecha ilegible se trata como no vigente');

// ---- Mensaje de invitación
const mensaje = mensajeInvitacion({ nombreNegocio: 'Bodega Ana', codigoNegocio: 'K7M2QX', codigoInvitacion: 'A1B2-C3D4-E5F6', dias: 7 });
afirmar(mensaje.includes('Bodega Ana') && mensaje.includes('K7M2QX') && mensaje.includes('A1B2-C3D4-E5F6') && mensaje.includes('7 días'), 'El mensaje de invitación lleva negocio, código del negocio, código de invitación y vencimiento');
afirmar(mensajeInvitacion({ nombreNegocio: 'X', codigoNegocio: 'K7M2QX', codigoInvitacion: 'A', dias: 1 }).includes('1 día.'), 'El mensaje dice «1 día» en singular');

// ---- Errores del servidor → español claro
afirmar(traducirErrorNube({ codigo: 'invalid_credentials', message: 'Invalid login credentials' }) === 'Usuario o contraseña incorrectos.', 'Credenciales malas → «Usuario o contraseña incorrectos.»');
afirmar(traducirErrorNube({ codigo: 'sin_conexion', message: '' }).includes('conexión'), 'Sin internet → mensaje de conexión');
afirmar(traducirErrorNube({ codigo: 'P0001', message: 'Solo un administrador puede invitar.' }) === 'Solo un administrador puede invitar.', 'Los mensajes que escribimos en el servidor se muestran tal cual');
afirmar(traducirErrorNube({ codigo: '42501', message: 'permission denied for table x' }) === 'No tienes permiso para hacer esto.', 'Sin permiso → mensaje claro (sin textos técnicos)');
afirmar(traducirErrorNube({ codigo: 'codigo_invalido', message: '' }).includes('invitación'), 'Código de invitación malo → mensaje claro');
afirmar(traducirErrorNube({ codigo: 'raro', message: '' }) === 'No se pudo completar. Inténtalo de nuevo.', 'Un error desconocido sin texto → mensaje genérico');

console.log('\n🎉 Reglas de la cuenta del negocio: todo bien.');
