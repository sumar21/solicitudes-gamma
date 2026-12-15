/**
 * Contraseñas de 00.Usuarios (15/12/2026, auditoría de seguridad).
 *
 * Hoy `Password_Usr` guarda la contraseña en TEXTO PLANO. Este módulo permite pasar a guardarla hasheada
 * (scrypt + sal) SIN cortar ningún login:
 *
 *   - LEER (`verificarPassword`): acepta los dos formatos — hash (`scrypt$…`) o texto plano — y compara en
 *     tiempo constante. Va siempre activo: es inofensivo mientras no haya hashes guardados.
 *   - ESCRIBIR (`paraGuardar`): devuelve el hash SOLO si la env `PASSWORD_HASH` vale `1`. Apagado (default)
 *     se sigue guardando como hasta ahora.
 *
 * ORDEN DE ACTIVACIÓN. PROD, TESTING y DEMO comparten la MISMA lista de usuarios: un hash escrito desde
 * un entorno lo tiene que poder leer el código de TODOS los demás. Primero se despliega esta versión (que
 * sabe leer hashes) en todos los entornos, incluido `main`; recién después se prende `PASSWORD_HASH=1`.
 * Si se prende antes, los usuarios cuya clave se haya convertido no pueden entrar al entorno con código viejo.
 * No hay vuelta atrás automática: un hash no se puede volver a texto plano (habría que resetear la clave).
 */
import { scryptSync, randomBytes, timingSafeEqual, createHash } from 'node:crypto';

const PREFIJO = 'scrypt';
const N = 16384, R = 8, P = 1, LARGO = 32;

export const hashActivo = (): boolean => String(process.env.PASSWORD_HASH ?? '').trim() === '1';
export const esHash = (guardado: string): boolean => guardado.startsWith(`${PREFIJO}$`);

export function hashPassword(plano: string): string {
  const sal = randomBytes(16);
  const hash = scryptSync(plano, sal, LARGO, { N, r: R, p: P });
  return `${PREFIJO}$${N}$${sal.toString('base64url')}$${hash.toString('base64url')}`;
}

/** Comparación en tiempo constante de dos strings de cualquier largo (se comparan sus SHA-256). */
function igualesSeguro(a: string, b: string): boolean {
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

export function verificarPassword(guardado: unknown, ingresado: unknown): boolean {
  if (typeof ingresado !== 'string' || ingresado === '') return false;
  const g = String(guardado ?? '');
  if (!g) return false;
  if (!esHash(g)) return igualesSeguro(g, ingresado); // formato actual: texto plano
  try {
    const [, n, salB64, hashB64] = g.split('$');
    const esperado = Buffer.from(hashB64, 'base64url');
    const calculado = scryptSync(ingresado, Buffer.from(salB64, 'base64url'), esperado.length, { N: Number(n) || N, r: R, p: P });
    return esperado.length === calculado.length && timingSafeEqual(esperado, calculado);
  } catch {
    return false; // hash malformado → no entra (nunca se compara como texto plano)
  }
}

/** Valor a escribir en Password_Usr: hasheado si PASSWORD_HASH=1, tal cual si no. */
export const paraGuardar = (plano: string): string => (hashActivo() ? hashPassword(plano) : plano);
