/**
 * Autorización server-side de la creación de un PRE-TICKET (api/tickets.ts POST con status
 * 'Presolicitud'). El gating es client-side (el botón "Pre-ticket" solo aparece con
 * can(user, 'crear_pre_ticket')), pero un POST directo con un token válido lo saltearía. Este seam
 * enforça lo mismo en el server (criterio de api/authz.ts):
 *   - Rol resuelto sin el permiso, o usuario SIN rol activo → 403.
 *   - No se pudo consultar (caída de SharePoint / Supabase) → no bloquea.
 * No hay chequeo de área: la Coordinadora pide camas de cualquier sector (no filtra por pisos).
 *
 * Devuelve `null` si está autorizado, o `{ status, error }` para cortar con ese código.
 */
import { exigirPermiso } from './authz.js';

export async function authzPreTicket(
  req: any,
  permiso: string,
): Promise<{ status: number; error: string } | null> {
  // Desde el 15/12/2026 delega en api/authz.ts: sigue sin bloquear si NO SE PUDO consultar el rol
  // (SharePoint / Supabase caídos), pero un usuario cuyo rol ya no existe o está inactivo se niega
  // — antes pasaba, y desactivar un rol le daba a sus usuarios todas las acciones protegidas.
  return exigirPermiso(req, permiso);
}
