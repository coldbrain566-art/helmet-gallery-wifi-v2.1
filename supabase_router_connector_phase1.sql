-- Helmet Gallery Router Connector Phase 1.1 (security-hardened)
-- Run only after taking a Supabase database backup.
CREATE TABLE IF NOT EXISTS public.routers (
  id bigserial PRIMARY KEY,
  router_id text NOT NULL UNIQUE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  location text,
  api_key_hash text NOT NULL UNIQUE,
  is_active boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'NEVER_CONNECTED',
  model text,
  firmware text,
  uptime_seconds bigint CHECK (uptime_seconds IS NULL OR uptime_seconds >= 0),
  last_ip text,
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_routers_last_seen
  ON public.routers (last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_routers_active
  ON public.routers (is_active);

-- Router records must never be readable/writable by browser clients.
-- The Node server uses the Supabase service-role/secret key server-side.
ALTER TABLE public.routers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.routers FROM anon, authenticated;
GRANT ALL ON TABLE public.routers TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.routers_id_seq TO service_role;
