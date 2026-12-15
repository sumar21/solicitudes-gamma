/**
 * Autorización server-side por PERMISO del rol (15/12/2026, auditoría de seguridad).
 *
 * Hasta acá los permisos de casi todas las acciones (crear_ticket, consolidar, abm_usuarios…) se
 * gateaban SOLO en la UI: con un token válido de cualquier cuenta, un request directo a la API los
 * saltaba. Este seam resuelve el rol EN EL SERVIDOR (usuario del token → Perfil_U en 00.Usuarios →
 * public.roles) y decide.
 *
 * Tres resultados posibles, y la diferencia importa:
 *   - 'ok'      → usuario y rol resueltos: se decide por `permissions`.
 *   - 'sin_rol' → el usuario se leyó bien pero su Perfil_U no matchea ningún rol ACTIVO (rol borrado,
 *                 renombrado o mal tipeado). SE NIEGA: es lo mismo que ve en pantalla (sin permisos =
 *                 solo lectura). Negar acá evita que desactivar un rol le dé a sus usuarios MÁS acceso.
 *   - 'fallo'   → no se pudo consultar (SharePoint / Supabase caídos, envs faltantes). En modo normal
 *                 NO bloquea (mismo criterio que el resto de la app: un hipo de Graph no puede frenar
 *                 la operatoria del hospital); queda logueado. En modo `estricto` (ABM de usuarios y
 *                 roles) SÍ bloquea con 503: administrar cuentas puede esperar a que vuelva el servicio.
 *
 * pre-ticket-authz.ts y cirugia-authz.ts usan este mismo criterio desde la 2ª tanda del 15/12/2026
 * (antes un rol eliminado / renombrado dejaba pasar TODAS sus acciones protegidas).
 *
 * Regla para agregar un chequeo nuevo: tiene que pedir EXACTAMENTE lo que ya pide la pantalla para
 * mostrar el botón (mismo permiso, misma alternativa). El servidor es una segunda capa, no una regla
 * distinta: nadie debe perder algo que hoy hace desde la UI.
 */
import { getRoleByName, getRolesCached, invalidateRoleCache, type RoleConfig } from './role-cache.js';
import { getUserAreasById, invalidateUserCache } from './user-cache.js';

export type RolResuelto =
  | { estado: 'ok'; role: RoleConfig; areas: string[] }
  | { estado: 'sin_rol'; areas: string[] }
  | { estado: 'fallo' };

export type Denegado = { status: number; error: string };

/** Rol y sectores VIGENTES del usuario del token (nunca del body). */
export async function resolverRol(req: any): Promise<RolResuelto> {
  const r = await resolverRolUnaVez(req);
  if (r.estado !== 'sin_rol') return r;
  // Puede ser un rol recién renombrado o reasignado, con los caches (2 y 5 min) todavía viejos: se relee una
  // vez antes de negar, para no frenar a todos los usuarios de ese rol mientras vencen.
  invalidateUserCache(String(req?.user?.id ?? ''));
  invalidateRoleCache();
  return resolverRolUnaVez(req);
}

async function resolverRolUnaVez(req: any): Promise<RolResuelto> {
  const userId = String(req?.user?.id ?? '');
  if (!userId) return { estado: 'fallo' };
  const userAreas = await getUserAreasById(userId);
  if (!userAreas) return { estado: 'fallo' }; // la lectura de SharePoint falló (≠ usuario sin rol)
  const areas = userAreas.assignedAreas ?? [];
  const role = userAreas.perfil ? await getRoleByName(userAreas.perfil) : null;
  if (role) return { estado: 'ok', role, areas };
  // Sin match: ¿el rol no existe, o no se pudieron leer los roles? getRolesCached devuelve [] cuando la
  // base falló y no hay cache — un hospital sin NINGÚN rol activo no es un estado real.
  const todos = await getRolesCached();
  if (!todos.length) return { estado: 'fallo' };
  return { estado: 'sin_rol', areas };
}

/**
 * Decide sobre un rol ya resuelto. `permisos`: alcanza con tener UNO. Devuelve null si pasa.
 * Separado de `exigirPermiso` para los handlers que además necesitan el rol (filtro de pisos).
 */
export function decidirPermiso(
  rol: RolResuelto,
  permisos: string | readonly string[],
  opts: { estricto?: boolean; userId?: string } = {},
): Denegado | null {
  const lista = Array.isArray(permisos) ? permisos : [permisos as string];
  if (rol.estado === 'fallo') {
    if (opts.estricto) return { status: 503, error: 'No se pudieron verificar tus permisos. Probá de nuevo en un momento.' };
    console.warn(`[authz] no se pudo resolver el rol de user=${opts.userId ?? '?'} — se deja pasar (${lista.join('|')})`);
    return null;
  }
  if (rol.estado === 'sin_rol') {
    return { status: 403, error: 'Tu usuario no tiene un rol activo. Pedile a un administrador que lo revise.' };
  }
  if (!lista.some(p => rol.role.permissions.includes(p))) {
    return { status: 403, error: `No tenés permiso para esta acción (${lista.join(' / ')}).` };
  }
  return null;
}

/** Atajo: resuelve el rol del request y decide. Devuelve null si está autorizado. */
export async function exigirPermiso(
  req: any,
  permisos: string | readonly string[],
  opts: { estricto?: boolean } = {},
): Promise<Denegado | null> {
  const rol = await resolverRol(req);
  return decidirPermiso(rol, permisos, { ...opts, userId: String(req?.user?.id ?? '') });
}

/**
 * Variante con condición libre sobre el rol (módulos, combinaciones de permisos) para los casos en que la
 * pantalla no gatea por UN permiso — p. ej. el panel de Comandas, que se abre con el módulo. `descripcion`
 * va en el mensaje del 403.
 */
export function decidirRol(
  rol: RolResuelto,
  cumple: (role: RoleConfig) => boolean,
  descripcion: string,
  opts: { estricto?: boolean; userId?: string } = {},
): Denegado | null {
  if (rol.estado === 'ok') {
    return cumple(rol.role) ? null : { status: 403, error: `No tenés permiso para esta acción (${descripcion}).` };
  }
  return decidirPermiso(rol, [], opts); // 'fallo' / 'sin_rol': mismo trato que un permiso común
}

/** Quién hizo la acción, SEGÚN EL TOKEN (no el body: permitía registrar algo a nombre de otro). El
 *  `operador` —la persona que se identificó en una cuenta compartida— es autodeclarado y sigue viniendo
 *  del cliente. Si el token no trae nombre (tokens muy viejos), se conserva el que mandó el cliente. */
export function actorDe(req: any): { id: string; nombre: string } {
  const id = String(req?.user?.id ?? '').trim() || String(req?.body?.userId ?? req?.body?.usuarioId ?? '').trim();
  const nombre = String(req?.user?.name ?? '').trim() || String(req?.body?.userName ?? req?.body?.usuario ?? '').trim();
  return { id, nombre };
}

/** Pisa en el body los campos de autoría con los del token, para que TODO el handler (filas, eventos, logs,
 *  texto de los push) use al usuario real aunque el cliente mande otro. Llamar al entrar al handler. */
export function fijarActor(req: any): void {
  const b = req?.body;
  if (!b || typeof b !== 'object') return;
  const { id, nombre } = actorDe(req);
  if (id) { if ('userId' in b || !('usuarioId' in b)) b.userId = id; if ('usuarioId' in b) b.usuarioId = id; }
  if (nombre) { if ('userName' in b || !('usuario' in b)) b.userName = nombre; if ('usuario' in b) b.usuario = nombre; }
}
