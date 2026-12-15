/**
 * Vercel serverless function — CRUD for the "00.Usuarios" SharePoint List.
 *
 * GET    /api/users          → all active users with Aplicacion_U = 'Traslados'
 * POST   /api/users          → create user (defaults: Aplicacion_U='Traslados', Status_U='Activo')
 * PATCH  /api/users          → update user fields  { spItemId, ...fields }
 * DELETE /api/users          → soft-delete user     { spItemId } → Status_U = 'Inactivo'
 *
 * AUTORIZACIÓN (15/12/2026): todos los métodos exigen el permiso `abm_usuarios`, resuelto en el
 * servidor (api/authz.ts, modo estricto). Antes alcanzaba con estar logueado: cualquier cuenta podía
 * listar usuarios, cambiarle la contraseña a un admin o asignarse otro rol con un request directo.
 * PATCH/DELETE solo tocan filas de ESTA aplicación (Aplicacion_U = 'Traslados') y con id numérico.
 */

import { graphFetch }  from './graph.js';
import { requireAuth } from './jwt.js';
import { getSupabaseAdmin, isSupabaseAdminConfigured } from './supabase-admin.js';
import { exigirPermiso } from './authz.js';
import { paraGuardar } from './password.js';
import { invalidateUserCache } from './user-cache.js';
import { olvidarCuenta } from './cuenta-activa.js';

const SITE_ID = process.env.SHAREPOINT_SITE_ID ?? '';
const LIST_ID = 'e623ad06-ff62-441f-b67d-666224af5805'; // 00.Usuarios

// Short codes ↔ full Area names for PisosAzafata_u (SP field is 255-char max)
const AREA_CODES: Record<string, string> = {
  'P4':  'Internacion 4° Piso HPR',
  'P5':  'Internacion 5° Piso HPR',
  'P6':  'Internacion 6° Piso HPR',
  'P7':  'Internacion 7° Piso HPR',
  'P8':  'Internacion 8° Piso HPR',
  'HIT': 'Internación Transitoria HPR',
  'HSS': 'Servicio de Neurofisiologia (Sueño) HPR',
  'HUC': 'Unidad Coronaria HPR',
  'HUQ': 'Unidad Recuperaciòn Postquirùrgica',
  'HUT': 'Unidad de Terapia Intensiva HPR',
};
const AREA_TO_CODE = Object.fromEntries(Object.entries(AREA_CODES).map(([k, v]) => [v, k]));

/** Convert stored SP value → full area names (handles both old full-name format and new codes) */
function decodeFloors(raw: string): string {
  if (!raw) return '';
  return raw.split(';').filter(Boolean).map(s => AREA_CODES[s.trim()] ?? s).join(';');
}

/** Convert full area names → short codes for SP storage */
function encodeFloors(raw: string): string {
  if (!raw) return '';
  return raw.split(';').filter(Boolean).map(s => AREA_TO_CODE[s.trim()] ?? s).join(';');
}

// ── SP item → User ──────────────────────────────────────────────────────────
interface User {
  id:       string;
  name:     string;
  email:    string;
  role:     string;
  sede:     string;
  username:       string;
  status:         string;
  assignedFloors: string;
}

function spToUser(item: Record<string, unknown>): User {
  const f = item.fields as Record<string, unknown>;
  return {
    id:       String(item.id),
    name:     String(f.ConcatName_Usr ?? f.Nombre_Usr ?? ''),
    email:    String(f.Mail_U ?? ''),
    role:     String(f.Perfil_U ?? ''),
    sede:     String(f.Sede_U ?? ''),
    username:       String(f.UsuarioApp_Usr ?? ''),
    status:         String(f.Status_U ?? ''),
    assignedFloors: decodeFloors(String(f.PisosAzafata_u ?? '')),
  };
}

// ── Partial user input → SP fields ──────────────────────────────────────────
interface UserInput {
  name?:     string;
  firstName?: string;
  email?:    string;
  role?:     string;
  sede?:     string;
  username?: string;
  password?:       string;
  status?:         string;
  assignedFloors?: string;
}

function userToFields(u: UserInput): Record<string, unknown> {
  const fields: Record<string, unknown> = {};

  if (u.name      !== undefined) fields.ConcatName_Usr  = u.name;
  if (u.firstName !== undefined) fields.Nombre_Usr      = u.firstName;
  if (u.email     !== undefined) fields.Mail_U          = u.email;
  if (u.role      !== undefined) fields.Perfil_U        = u.role;
  if (u.sede      !== undefined) fields.Sede_U          = u.sede;
  if (u.username  !== undefined) fields.UsuarioApp_Usr  = u.username;
  if (u.password  !== undefined) fields.Password_Usr    = paraGuardar(String(u.password)); // hash si PASSWORD_HASH=1
  if (u.status         !== undefined) fields.Status_U        = u.status;
  if (u.assignedFloors !== undefined) fields.PisosAzafata_u  = encodeFloors(u.assignedFloors);

  fields.Title = '[sumar]';

  return fields;
}

/** Id de item de SharePoint: solo dígitos. Va interpolado en la URL de Graph (`/items/<id>/fields`),
 *  así que cualquier otra cosa (`1/../..`, `?`, `#`) podría redirigir el PATCH a otra lista. */
const esIdValido = (id: unknown): boolean => /^\d{1,12}$/.test(String(id ?? ''));

/** ¿La fila es un usuario de MediFlow? 00.Usuarios es compartida con otras aplicaciones: sin esto, el
 *  ABM podría cambiarle contraseña / rol a una cuenta de otra app. */
async function esUsuarioDeTraslados(spItemId: string): Promise<boolean> {
  const r = await graphFetch(`/sites/${SITE_ID}/lists/${LIST_ID}/items/${spItemId}?$expand=fields`);
  if (!r.ok) return false;
  const item = (await r.json()) as { fields?: Record<string, unknown> };
  return String(item.fields?.Aplicacion_U ?? '').trim() === 'Traslados';
}

// ── Handler ─────────────────────────────────────────────────────────────────
async function handler(req: any, res: any) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();

  if (!SITE_ID) {
    return res.status(503).json({ error: 'SHAREPOINT_SITE_ID not configured' });
  }

  // Permiso del ABM, verificado en el servidor para TODOS los métodos (incluido el GET: el listado
  // trae usuario, mail, rol y sectores de todas las cuentas).
  const denegado = await exigirPermiso(req, 'abm_usuarios', { estricto: true });
  if (denegado) return res.status(denegado.status).json({ error: denegado.error });

  try {
    // ── GET ──────────────────────────────────────────────────────────────
    if (req.method === 'GET') {
      const filter = encodeURIComponent(
        "fields/Aplicacion_U eq 'Traslados' and fields/Status_U eq 'Activo'",
      );

      const spRes = await graphFetch(
        `/sites/${SITE_ID}/lists/${LIST_ID}/items?$expand=fields&$top=500&$filter=${filter}`,
        { headers: { Prefer: 'HonorNonIndexedQueriesWarningMayFailRandomly' } },
      );

      if (!spRes.ok) throw new Error(`SP GET failed (${spRes.status}): ${await spRes.text()}`);

      const data  = (await spRes.json()) as { value: Record<string, unknown>[] };
      const users = (data.value ?? []).map(spToUser);

      return res.status(200).json({ users });
    }

    // ── POST ─────────────────────────────────────────────────────────────
    if (req.method === 'POST') {
      const input = req.body as UserInput;

      if (!input.username || !input.password || !input.name) {
        return res.status(400).json({ error: 'username, password and name are required' });
      }

      const fields = userToFields(input);
      fields.Aplicacion_U = 'Traslados';
      fields.Status_U     = 'Activo';

      const spRes = await graphFetch(
        `/sites/${SITE_ID}/lists/${LIST_ID}/items`,
        {
          method: 'POST',
          body:   JSON.stringify({ fields }),
        },
      );

      if (!spRes.ok) throw new Error(`SP POST failed (${spRes.status}): ${await spRes.text()}`);

      const data = (await spRes.json()) as { id: string };
      return res.status(201).json({ id: data.id });
    }

    // ── PATCH ────────────────────────────────────────────────────────────
    if (req.method === 'PATCH') {
      const { spItemId, ...updates } = req.body as UserInput & { spItemId: string };
      if (!spItemId) return res.status(400).json({ error: 'spItemId required' });
      if (!esIdValido(spItemId)) return res.status(400).json({ error: 'spItemId inválido' });
      if (!(await esUsuarioDeTraslados(String(spItemId)))) return res.status(404).json({ error: 'Usuario no encontrado' });

      const fields = userToFields(updates);
      // Remove fields that are calculated or read-only
      delete fields.ConcatName_Usr;
      delete fields.Title;
      // Se loguea QUÉ campos cambian, nunca los valores: acá viaja Password_Usr en texto plano.
      console.log('[api/users] PATCH spItemId:', spItemId, 'por user:', req.user?.id, 'campos:', Object.keys(fields).join(','));

      const spRes = await graphFetch(
        `/sites/${SITE_ID}/lists/${LIST_ID}/items/${spItemId}/fields`,
        {
          method: 'PATCH',
          body:   JSON.stringify(fields),
        },
      );

      if (!spRes.ok) throw new Error(`SP PATCH failed (${spRes.status}): ${await spRes.text()}`);
      invalidateUserCache(String(spItemId)); olvidarCuenta(spItemId); // rol/sectores nuevos valen ya para los chequeos de permisos

      // ── Propagar sector/rol a las suscripciones push del usuario ─────────────
      // assigned_areas y user_role en public.push_subscriptions son un SNAPSHOT tomado al
      // suscribir (login). Sin esto, el filtro por sector del push (subAreaMatches) y el lookup
      // de rol de la Edge Function usan los valores VIEJOS hasta que el usuario se re-loguee.
      // Al editarlos acá, se actualizan en el acto todas las subs de ese user_id (spItemId).
      // Best-effort y NO bloqueante: si falla, el guardado del usuario igual fue OK (el re-login
      // reconcilia). No se filtra por entorno: sector/rol son atributos globales del usuario.
      try {
        const subPatch: Record<string, unknown> = {};
        if (updates.assignedFloors !== undefined) {
          subPatch.assigned_areas = String(updates.assignedFloors).split(';').map(s => s.trim()).filter(Boolean);
        }
        if (updates.role !== undefined) subPatch.user_role = String(updates.role);
        if (Object.keys(subPatch).length > 0 && isSupabaseAdminConfigured()) {
          const { error } = await getSupabaseAdmin()
            .from('push_subscriptions').update(subPatch).eq('user_id', String(spItemId));
          if (error) console.error('[api/users] sync push_subscriptions falló:', error.message);
        }
      } catch (e: any) {
        console.error('[api/users] sync push_subscriptions error:', e?.message ?? e);
      }

      return res.status(200).json({ ok: true });
    }

    // ── DELETE (soft-delete → set Status_U = 'Inactivo') ─────────────────
    if (req.method === 'DELETE') {
      const { spItemId } = req.body as { spItemId: string };
      if (!spItemId) return res.status(400).json({ error: 'spItemId required' });
      if (!esIdValido(spItemId)) return res.status(400).json({ error: 'spItemId inválido' });
      if (!(await esUsuarioDeTraslados(String(spItemId)))) return res.status(404).json({ error: 'Usuario no encontrado' });

      const spRes = await graphFetch(
        `/sites/${SITE_ID}/lists/${LIST_ID}/items/${spItemId}/fields`,
        {
          method: 'PATCH',
          body:   JSON.stringify({ Status_U: 'Inactivo' }),
        },
      );

      if (!spRes.ok) throw new Error(`SP DELETE failed (${spRes.status}): ${await spRes.text()}`);
      invalidateUserCache(String(spItemId)); olvidarCuenta(spItemId);

      // ── Borrar las suscripciones push del usuario dado de baja ──────────────
      // Status_U='Inactivo' bloquea el LOGIN (api/auth.ts), pero los dos caminos de push filtran
      // por rol y permisos — NUNCA miran el estado del usuario. Sin este borrado, el dispositivo
      // de alguien que se fue sigue recibiendo push con nombres de pacientes. Antes eso se cortaba
      // solo por la ventana de sub stale; ahora que son 90 días (ver push-utils.ts), la baja
      // explícita ES el mecanismo de corte y tiene que limpiar acá.
      // No se filtra por entorno: la baja es global. Best-effort — si falla, la baja igual fue OK.
      try {
        if (isSupabaseAdminConfigured()) {
          const { error } = await getSupabaseAdmin()
            .from('push_subscriptions').delete().eq('user_id', String(spItemId));
          if (error) console.error('[api/users] borrado de push_subscriptions falló:', error.message);
        }
      } catch (e: any) {
        console.error('[api/users] borrado de push_subscriptions error:', e?.message ?? e);
      }

      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err: any) {
    console.error('[api/users]', err);
    return res.status(500).json({ error: err.message ?? 'Internal error' });
  }
}

export default requireAuth(handler);
