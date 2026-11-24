-- Helmet Gallery V2: safe ID defaults for the existing bigint primary keys.
-- Run in Supabase SQL Editor only after exporting/backing up the database.
-- Existing rows and IDs are preserved.

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['customers','payments','vouchers'] LOOP
    EXECUTE format('CREATE SEQUENCE IF NOT EXISTS public.%I_id_seq', t);
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN id SET DEFAULT nextval(''public.%I_id_seq''::regclass)', t, t);
    EXECUTE format('ALTER SEQUENCE public.%I_id_seq OWNED BY public.%I.id', t, t);
    EXECUTE format(
      'SELECT setval(''public.%I_id_seq''::regclass, COALESCE((SELECT MAX(id) FROM public.%I), 0) + 1, false)',
      t, t
    );
  END LOOP;
END $$;

-- Speed profile fields required by the future package editor.
ALTER TABLE public.packages
  ADD COLUMN IF NOT EXISTS download_kbps integer,
  ADD COLUMN IF NOT EXISTS upload_kbps integer;

-- Helpful indexes for dashboard and customer/device lookups.
CREATE INDEX IF NOT EXISTS idx_payments_created_at ON public.payments (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_device_created ON public.payments (device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vouchers_created_at ON public.vouchers (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vouchers_device ON public.vouchers (device_id);
CREATE INDEX IF NOT EXISTS idx_customers_created_at ON public.customers (created_at DESC);
