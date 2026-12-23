-- Revisão de segurança: nega por padrão o que a chave pública e usuários comuns não precisam.
-- Aplicar ANTES de publicar as funções novas (verify/send-whatsapp-otp usam as funções abaixo).

-- 1. Funções internas: só o service_role (edge functions) e o próprio banco.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (
      'backfill_missing_profiles', 'calculate_user_badges', 'check_and_increment_prd_usage',
      'cleanup_expired_otps', 'cleanup_old_prd_usage', 'decrement_likes', 'decrypt_hotmart_email',
      'decrypt_text', 'encrypt_text', 'get_user_active_event', 'get_user_by_phone', 'get_voting_metrics',
      'increment_event_participant_points', 'increment_event_participant_prds', 'increment_event_stats',
      'increment_likes', 'refresh_admin_stats_cache', 'refresh_funnel_stats', 'validate_document_counters')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;

  -- Usadas pelo app logado, nunca por visitante.
  FOR f IN
    SELECT p.oid::regprocedure FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (
      'get_prd_limit', 'get_user_full_context', 'get_user_prd_permissions', 'increment_remixes')
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated, service_role', f);
  END LOOP;
END $$;

-- 2. Relatórios de admin: a original sai da API (schema private) e a pública confere quem chama.
CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;

DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT p.oid, p.proname, p.proretset,
           pg_get_function_arguments(p.oid) AS args,
           pg_get_function_identity_arguments(p.oid) AS identity_args,
           pg_get_function_result(p.oid) AS result,
           coalesce((SELECT string_agg('$' || i, ', ' ORDER BY i) FROM generate_series(1, p.pronargs) i), '') AS call_args
    FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace AND p.proname IN (
      'get_users_with_details', 'get_auth_users_count', 'get_active_users_24h', 'get_top_users_by_cost',
      'get_funnel_stats', 'get_source_performance', 'get_acquisition_metrics', 'check_profile_sync')
  LOOP
    EXECUTE format('ALTER FUNCTION public.%I(%s) SET SCHEMA private', r.proname, r.identity_args);
    EXECUTE format($f$
      CREATE FUNCTION public.%1$I(%2$s) RETURNS %3$s
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $w$
      BEGIN
        IF auth.role() IS DISTINCT FROM 'service_role'
           AND NOT public.has_role(auth.uid(), 'admin'::public.app_role) THEN
          RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
        %4$s private.%1$I(%5$s);
      END $w$
    $f$, r.proname, r.args, r.result,
         CASE WHEN r.proretset THEN 'RETURN QUERY SELECT * FROM' ELSE 'RETURN' END, r.call_args);
    EXECUTE format('REVOKE EXECUTE ON FUNCTION public.%I(%s) FROM PUBLIC, anon', r.proname, r.identity_args);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%I(%s) TO authenticated, service_role', r.proname, r.identity_args);
  END LOOP;
END $$;

-- 3. profiles: telefone e e-mail só para o dono e para admin.
DROP POLICY IF EXISTS "Public profiles are readable by everyone" ON public.profiles;
-- A view só tem colunas públicas; passa a ler como dona, já que a policy pública saiu.
ALTER VIEW public.public_profiles SET (security_invoker = off, security_barrier = true);
REVOKE ALL ON public.public_profiles FROM anon, authenticated;
GRANT SELECT ON public.public_profiles TO anon, authenticated;

-- Status de votação (com e-mail): só admin.
CREATE OR REPLACE VIEW public.event_participants_voting_status AS
SELECT ep.event_slug, ep.user_id, p.name, p.username, p.email, p.avatar_url,
  ebs.current_team_name AS voting_for_team,
  CASE WHEN etv.voter_user_id IS NOT NULL THEN true ELSE false END AS has_voted,
  etv.created_at AS voted_at, etv.weighted_score, etv.score_viability, etv.score_innovation,
  etv.score_pitch, etv.score_demo, ep.registered_at
FROM public.event_participants ep
LEFT JOIN public.profiles p ON p.id = ep.user_id
LEFT JOIN public.event_broadcast_state ebs ON ebs.event_slug = ep.event_slug
LEFT JOIN public.event_team_votes etv ON etv.voter_user_id = ep.user_id
  AND etv.event_slug = ep.event_slug AND etv.team_name = ebs.current_team_name
WHERE public.has_role(auth.uid(), 'admin'::public.app_role)
ORDER BY has_voted DESC, p.name ASC;
REVOKE ALL ON public.event_participants_voting_status FROM anon, authenticated;
GRANT SELECT ON public.event_participants_voting_status TO authenticated;

-- 4. Escrita que é só das edge functions.
ALTER POLICY "Service role can insert documents" ON public.document_history TO service_role;
ALTER POLICY "Service role can insert analytics" ON public.prd_analytics TO service_role;
ALTER POLICY "Service role can insert acquisition data" ON public.user_acquisition TO service_role;
ALTER POLICY "Service role can insert logs" ON public.event_control_log TO service_role;
-- Pontos e contagem de PRDs: o participante não escreve na própria linha.
DROP POLICY IF EXISTS "Allow service role and user self-management" ON public.event_participants;
-- Cache de compra: se o usuário escreve, ele se declara comprador.
DROP POLICY IF EXISTS "Users can insert own cache" ON public.hotmart_validation_cache;
DROP POLICY IF EXISTS "Users can update own cache" ON public.hotmart_validation_cache;
-- Tabela sem RLS.
ALTER TABLE public.funnel_stats_cache ENABLE ROW LEVEL SECURITY;

-- 5. Limite de envios e de tentativas do código por WhatsApp.
CREATE OR REPLACE FUNCTION public.register_otp(p_phone text, p_code text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('otp:' || p_phone));
  -- 1 envio por minuto, 5 por hora, 10 por dia, por telefone.
  IF EXISTS (SELECT 1 FROM otp_codes WHERE phone = p_phone AND created_at > now() - interval '1 minute')
     OR (SELECT count(*) FROM otp_codes WHERE phone = p_phone AND created_at > now() - interval '1 hour') >= 5
     OR (SELECT count(*) FROM otp_codes WHERE phone = p_phone AND created_at > now() - interval '1 day') >= 10
  THEN
    RETURN false;
  END IF;
  INSERT INTO otp_codes (phone, code, expires_at) VALUES (p_phone, p_code, now() + interval '10 minutes');
  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION public.consume_otp(p_phone text, p_code text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE otp otp_codes%ROWTYPE;
BEGIN
  -- Só o código mais recente vale: pedir vários não multiplica as tentativas.
  SELECT * INTO otp FROM otp_codes WHERE phone = p_phone ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND OR otp.verified OR otp.expires_at <= now() OR coalesce(otp.attempts, 0) >= 5 THEN
    RETURN false;
  END IF;
  UPDATE otp_codes SET attempts = coalesce(attempts, 0) + 1, verified = (code = p_code) WHERE id = otp.id;
  RETURN otp.code = p_code;
END $$;

REVOKE EXECUTE ON FUNCTION public.register_otp(text, text), public.consume_otp(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.register_otp(text, text), public.consume_otp(text, text) TO service_role;
