/**
 * JWT helpers — sign, verify, and requireAuth middleware.
 * Uses `jose` (pure JS, compatible with Vercel serverless + Edge).
 *
 * Token lifetime: ~10 años (EXPIRY_DEFAULT) — requerimiento del hospital: la PWA no desloguea.
 * Secret: JWT_SECRET env var — must be a long random string.
 *
 * Sin JWT_SECRET (15/12/2026): antes se firmaba con un valor por defecto que está en el repo — cualquiera
 * que lo conozca podía fabricarse un token de cualquier usuario. Ahora, en un deploy (Vercel) sin la
 * variable NO se firma ni se valida nada (login → 500, requests → 401) y queda logueado. El valor por
 * defecto solo vale corriendo en local (dev-server), para no trabar el desarrollo.
 */

import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { cuentaHabilitada } from './cuenta-activa.js';

const DESPLEGADO = !!(process.env.VERCEL || process.env.VERCEL_ENV || process.env.VERCEL_URL);
// trim() solo para detectar vacío: se firma con el valor TAL CUAL, si no un espacio de más en la env cerraría todas las sesiones.
const RAW_SECRET = (process.env.JWT_SECRET ?? '').trim() ? process.env.JWT_SECRET! : (DESPLEGADO ? '' : 'dev-secret-change-in-production');
if (!RAW_SECRET) console.error('[jwt] JWT_SECRET no está configurado en este deploy: no se firman ni se validan tokens.');
const SECRET: Uint8Array | null = RAW_SECRET ? new TextEncoder().encode(RAW_SECRET) : null;
function secreto(): Uint8Array {
  if (!SECRET) throw new Error('JWT_SECRET no configurado');
  return SECRET;
}
const EXPIRY_DEFAULT  = '3650d'; // ~10 años — PWA en celular, no tiene sentido desloguear

export interface AppTokenPayload extends JWTPayload {
  id:    string;
  name:  string;
  role:  string;
  sede:  string;
  email: string;
}

// ── Sign ─────────────────────────────────────────────────────────────────────
export async function signToken(payload: Omit<AppTokenPayload, keyof JWTPayload>): Promise<string> {
  const expiry = EXPIRY_DEFAULT;
  return new SignJWT(payload as JWTPayload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(expiry)
    .sign(secreto());
}

// ── Verify ────────────────────────────────────────────────────────────────────
export async function verifyToken(token: string): Promise<AppTokenPayload> {
  const { payload } = await jwtVerify(token, secreto(), { algorithms: ['HS256'] });
  return payload as AppTokenPayload;
}

// ── requireAuth middleware ────────────────────────────────────────────────────
type Handler = (req: any, res: any) => Promise<unknown>;

export function requireAuth(handler: Handler): Handler {
  return async (req: any, res: any) => {
    const authHeader = req.headers?.authorization ?? '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'No autorizado — token requerido' });
    }

    try {
      const token = authHeader.slice(7);
      req.user    = await verifyToken(token);
      // Cuenta dada de baja o de otra aplicación: el token es válido pero ya no habilita (api/cuenta-activa.ts).
      if (!(await cuentaHabilitada(req.user.id))) {
        return res.status(401).json({ error: 'Tu usuario ya no está activo en MediFlow.' });
      }
      return handler(req, res);
    } catch {
      return res.status(401).json({ error: 'Token inválido o expirado' });
    }
  };
}

// Nota: hubo un middleware `requireAuthAndLocation` que validaba IP+geo en cada
// request autenticado. Se removió en favor de revalidación periódica desde el
// frontend (cada 5 min llama a /api/validate-location). La validación per-request
// generaba falsos kicks por flake de IP (multi-WAN), geo basura del browser
// (cache vieja del navegador) y cache stale entre Vercel function instances.
// La revalidación periódica preserva el contrato "usuario que se va del hospital
// es expulsado" con una ventana de máximo 5 min. Si en el futuro se necesita
// validación estricta por endpoint, recuperar el middleware desde git history.
