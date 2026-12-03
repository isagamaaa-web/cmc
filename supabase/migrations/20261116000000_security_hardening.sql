-- Security hardening (2026-11-16)
--
-- 1. The browser never talks to Supabase directly, so the `anon` and
--    `authenticated` roles do not need any access to patient data. Revoke it.
-- 2. Remove the permissive RLS policies that allowed anyone to read or insert
--    appointments through the public Data API.
-- 3. Drop the unused `admin_config` table (it held a weak, publicly known hash).
-- 4. Add a service-role-only audit trail for staff actions.
--
-- Apply this migration before deploying the application changes.

/* ------------------------------- appointments ------------------------------ */

ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Appointments are insertable by anyone" ON public.appointments;
DROP POLICY IF EXISTS "Appointments are viewable by anon" ON public.appointments;
DROP POLICY IF EXISTS "Appointments are publicly readable" ON public.appointments;
DROP POLICY IF EXISTS "Appointments are publicly insertable" ON public.appointments;

REVOKE ALL ON public.appointments FROM anon;
REVOKE ALL ON public.appointments FROM authenticated;
GRANT ALL ON public.appointments TO service_role;

-- Index for the portal's newest-first listing.
CREATE INDEX IF NOT EXISTS appointments_created_at_idx
  ON public.appointments (created_at DESC);

/* ------------------------------ app_settings ------------------------------- */

ALTER TABLE public.app_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.app_settings FROM anon;
REVOKE ALL ON public.app_settings FROM authenticated;
GRANT ALL ON public.app_settings TO service_role;

/* ----------------------------- service_prices ------------------------------ */

-- Prices are served through a server function; the browser does not read the
-- table directly.
REVOKE ALL ON public.service_prices FROM anon;
REVOKE ALL ON public.service_prices FROM authenticated;
GRANT ALL ON public.service_prices TO service_role;

DROP POLICY IF EXISTS "Service prices are publicly readable" ON public.service_prices;

/* ------------------------------ admin_config ------------------------------- */

-- Unused since the unified staff PIN (app_settings.staff_pin_hash).
DROP TABLE IF EXISTS public.admin_config;

/* ------------------------------- admin_audit ------------------------------- */

CREATE TABLE IF NOT EXISTS public.admin_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  at timestamptz NOT NULL DEFAULT now(),
  action text NOT NULL,
  target_id text,
  detail text
);

ALTER TABLE public.admin_audit ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.admin_audit FROM anon;
REVOKE ALL ON public.admin_audit FROM authenticated;
GRANT ALL ON public.admin_audit TO service_role;

CREATE INDEX IF NOT EXISTS admin_audit_at_idx ON public.admin_audit (at DESC);
