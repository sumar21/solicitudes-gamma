-- Lectura directa desde el navegador: solo columnas de control (15/12/2026, api/alcance.ts).
--
-- El navegador tiene un pase de Supabase (rol `authenticated`) para Realtime. Con ese pase también podía leer por
-- REST las tablas enteras de su entorno, con nombre de paciente, salteando el recorte por rol y piso de la API.
-- La app NUNCA lee filas de estas tablas: usa el evento de Realtime como aviso y vuelve a pedir los datos a /api.
--
-- Se quita el SELECT de tabla y se deja el de las columnas sin datos clínicos. Realtime respeta los permisos por
-- columna (manda solo las permitidas); necesita la clave primaria y `entorno` (lo usa la policy).
-- `notificaciones` no cambia: cada usuario ya ve solo las suyas. El servidor (service_role) no se ve afectado.
--
-- OJO: `id` es la clave primaria de las seis (en traslados también: NO es id_univoco). Sin SELECT sobre la clave,
-- Realtime no entrega el evento y la pantalla dejaría de actualizarse sola.
--
-- Volver atrás: grant select on <tabla> to authenticated;

do $$
declare t text;
begin
  -- Publicadas en Realtime: clave + entorno + marca de tiempo.
  foreach t in array array['traslados','limpiezas','limpiezas_rutina','comandas','cirugia_traslados','cirugia_marcas'] loop
    execute format('revoke select on public.%I from authenticated', t);
    execute format('grant select (id, entorno, updated_at) on public.%I to authenticated', t);
  end loop;
  -- No publicadas: el navegador no las usa para nada.
  foreach t in array array['traslado_eventos','traslado_obs','cirugia_eventos','dieta_cambios','ayuno_cambios','carga_menu'] loop
    execute format('revoke select on public.%I from authenticated', t);
  end loop;
end $$;
