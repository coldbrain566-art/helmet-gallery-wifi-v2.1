-- Helmet Gallery router telemetry (additive; existing router/payment/voucher data is preserved)
alter table public.routers add column if not exists telemetry jsonb not null default '{}'::jsonb;
