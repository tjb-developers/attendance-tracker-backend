-- ============================================================================
-- System Audit Logs Table & Immutability Policy (Super Admin Only)
-- Stores immutable audit trails for administrative actions across the system.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NULL,
  user_name TEXT NULL,
  user_email TEXT NULL,
  action TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NULL,
  payload JSONB NULL DEFAULT '{}'::jsonb,
  ip_address TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON public.audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON public.audit_logs (action);
CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON public.audit_logs (entity);

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

-- Enforce append-only immutability at DB level
CREATE OR REPLACE FUNCTION public._prevent_audit_logs_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs records are immutable and cannot be modified or deleted'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON public.audit_logs;
CREATE TRIGGER trg_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public._prevent_audit_logs_mutation();

REVOKE ALL ON TABLE public.audit_logs FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA public TO service_role;
GRANT SELECT, INSERT ON TABLE public.audit_logs TO service_role;

DROP POLICY IF EXISTS audit_logs_service_role_select ON public.audit_logs;
CREATE POLICY audit_logs_service_role_select
  ON public.audit_logs
  FOR SELECT
  TO service_role
  USING (true);

DROP POLICY IF EXISTS audit_logs_service_role_insert ON public.audit_logs;
CREATE POLICY audit_logs_service_role_insert
  ON public.audit_logs
  FOR INSERT
  TO service_role
  WITH CHECK (true);
