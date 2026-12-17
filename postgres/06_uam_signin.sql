-- =============================================================================
-- Sign-in through the company Access Portal (UAM)
-- Run once on an existing database, before starting the version of the app that signs in through UAM:
--   psql -h <host> -U <user> -d <database> -v ON_ERROR_STOP=1 -f postgres/06_uam_signin.sql
-- Safe to run again.
--
-- * app_users.uam_sub: the person's UAM account ID. The server fills it in at their first sign-in
--   (by matching the profile's username to their UAM username, Employee No. or email) and finds the
--   profile by it afterwards (server/profile.ts).
-- * Passwords are no longer used: the column is emptied and may be left empty.
-- =============================================================================
BEGIN;

ALTER TABLE public.app_users ADD COLUMN IF NOT EXISTS uam_sub TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_app_users_uam_sub ON public.app_users (uam_sub) WHERE uam_sub IS NOT NULL;

ALTER TABLE public.app_users ALTER COLUMN password DROP NOT NULL;
UPDATE public.app_users SET password = NULL WHERE password IS NOT NULL;

COMMIT;
