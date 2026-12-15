/**
 * /api/push-subscribe — alta/baja de suscripciones Web Push en Supabase public.push_subscriptions.
 *
 * POST   (requiere auth): body { endpoint, keys:{p256dh,auth} }. Usuario, rol, sectores y sede salen del
 *        token y de 00.Usuarios — lo que mande el body en userId / role / assignedAreas se ignora.
 *        UPSERT por endpoint. El índice UNIQUE(endpoint) garantiza UNA fila por dispositivo:
 *        el bug de suscripciones duplicadas (que en SP requería findRowsByEndpoint + dedup manual
 *        + prunePerUser, todo racy) se vuelve estructuralmente imposible. Actualiza last_seen_at
 *        (heartbeat) en cada alta/refresco → el sender descarta las stale (>36h).
 * DELETE (SIN auth): body { endpoint }. Borra la fila de ese endpoint (logout).
 *        No exige token porque el logout también ocurre con la sesión ya expirada (auto-logout por
 *        vencimiento / revocación de ubicación) — si exigiéramos auth, esos casos nunca limpiarían
 *        la suscripción. El endpoint es un secreto inadivinable (URL larga del push service).
 */
import { requireAuth } from './jwt.js';
import { getSupabaseAdmin } from './supabase-admin.js';
import { getUserAreasById } from './user-cache.js';

const ENTORNO = (process.env.ENTORNO ?? 'TESTING').trim();

/** El cliente manda los sectores como string ';'-joined (o array). */
function toAreas(x: unknown): string[] {
  if (Array.isArray(x)) return x.map(String).filter(Boolean);
  return String(x ?? '').split(';').map(s => s.trim()).filter(Boolean);
}

/** El endpoint es una URL a la que el servidor después hace POST (web-push): solo https. */
function endpointValido(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  try { return new URL(endpoint).protocol === 'https:'; } catch { return false; }
}

async function handlePost(req: any, res: any) {
  const { endpoint, keys } = req.body ?? {};
  if (!endpoint || !keys) return res.status(400).json({ error: 'endpoint and keys required' });
  if (!endpointValido(endpoint)) return res.status(400).json({ error: 'endpoint inválido' });
  if (typeof keys !== 'object' || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') {
    return res.status(400).json({ error: 'keys inválidas' });
  }
  // IDENTIDAD DEL SERVIDOR, NUNCA DEL BODY (15/12/2026). `user_role` y `assigned_areas` deciden qué push
  // recibe el dispositivo (los tres senders filtran por esas columnas): si los declara el cliente, cualquier
  // cuenta se anota con el rol de Admisión y sin sectores y recibe los push de todo el hospital, con nombre
  // de paciente. El usuario sale del token; rol y sectores, de 00.Usuarios (user-cache, 2 min).
  // El body sigue trayendo userId / role / assignedAreas (clientes ya desplegados): se ignoran.
  const userId = String(req.user?.id ?? '');
  if (!userId) return res.status(401).json({ error: 'Token sin usuario' });
  const base = {
    endpoint,
    keys: { p256dh: keys.p256dh, auth: keys.auth }, // jsonb { p256dh, auth }
    last_seen_at: new Date().toISOString(),
    version: String(req.body?.version ?? ''), // versión del build del cliente (captura en login/heartbeat)
  };
  try {
    const supa = getSupabaseAdmin();
    const vigente = await getUserAreasById(userId);
    if (!vigente) {
      // SharePoint no respondió: NO se inventa rol ni sectores (sectores vacíos = recibe todo). Si el
      // dispositivo ya tiene su fila de ESTE usuario, se refresca solo el heartbeat y conserva lo que tenía;
      // si no, 503 y el próximo heartbeat del cliente (cada pocos minutos) lo reintenta.
      const { data: upd, error } = await supa.from('push_subscriptions').update(base)
        .eq('endpoint', endpoint).eq('user_id', userId).eq('entorno', ENTORNO).select('endpoint');
      if (error) console.error('[push-subscribe] heartbeat sin rol falló:', error.message);
      if (upd?.length) return res.status(200).json({ ok: true, pendiente: true });
      return res.status(503).json({ error: 'No se pudo verificar el usuario; se reintenta solo.' });
    }
    const { error } = await supa.from('push_subscriptions').upsert(
      {
        ...base,
        user_id: userId,
        user_role: vigente.perfil,
        // Sin sectores en el ABM valen los que eligió en la app: vacío significa "recibe todos", así que esto
        // solo puede recortar, nunca ampliar.
        assigned_areas: vigente.assignedAreas.length ? vigente.assignedAreas : toAreas(req.body?.assignedAreas),
        sede: String(req.user?.sede ?? 'HPR'),
        entorno: ENTORNO,
      },
      { onConflict: 'endpoint' },          // UNIQUE(endpoint) → alta idempotente, sin duplicados
    );
    if (error) {
      console.error('[push-subscribe] upsert failed:', error.message);
      return res.status(500).json({ error: 'Failed to save subscription' });
    }
    return res.status(200).json({ ok: true });
  } catch (err: any) {
    console.error('[push-subscribe] POST error:', err);
    return res.status(500).json({ error: 'Failed to save subscription' });
  }
}

async function handleDelete(req: any, res: any) {
  const { endpoint } = req.body ?? {};
  if (!endpoint) return res.status(400).json({ error: 'endpoint required' });
  try {
    // endpoint es UNIQUE global → borra la única fila del dispositivo (sin filtrar por entorno).
    const supa = getSupabaseAdmin();
    const { error } = await supa.from('push_subscriptions').delete().eq('endpoint', String(endpoint));
    if (error) console.error('[push-subscribe] DELETE error:', error.message);
    return res.status(200).json({ ok: true });
  } catch (err: any) {
    console.error('[push-subscribe] DELETE error:', err);
    return res.status(200).json({ ok: true }); // nunca bloquear el logout
  }
}

export default async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();

  // DELETE sin auth (ver cabecera). POST exige token válido.
  if (req.method === 'DELETE') return handleDelete(req, res);
  if (req.method === 'POST') return requireAuth((rq: any, rs: any) => handlePost(rq, rs))(req, res);
  return res.status(405).json({ error: 'Method not allowed' });
}
