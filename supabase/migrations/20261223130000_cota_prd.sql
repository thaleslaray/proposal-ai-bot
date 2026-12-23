-- A cota de PRD passa a ser cobrada antes da chamada de IA.

-- Cria a linha sem zerar a de um pedido simultâneo (antes: ON CONFLICT DO UPDATE usage_count = 0).
CREATE OR REPLACE FUNCTION public.check_and_increment_prd_usage(p_user_id UUID, p_daily_limit INTEGER)
RETURNS TABLE(allowed BOOLEAN, current_count INTEGER, reset_time TIMESTAMPTZ)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_count INTEGER;
  v_date DATE;
  v_reset TIMESTAMPTZ := (CURRENT_DATE + INTERVAL '1 day')::TIMESTAMPTZ;
BEGIN
  INSERT INTO prd_usage_tracking (user_id, usage_count, usage_date)
  VALUES (p_user_id, 0, CURRENT_DATE)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT t.usage_count, t.usage_date INTO v_count, v_date
  FROM prd_usage_tracking t WHERE t.user_id = p_user_id FOR UPDATE;

  IF v_date < CURRENT_DATE THEN v_count := 0; END IF;

  IF p_daily_limit <> -1 AND v_count >= p_daily_limit THEN
    RETURN QUERY SELECT false, v_count, v_reset;
    RETURN;
  END IF;

  UPDATE prd_usage_tracking t
  SET usage_count = v_count + 1, usage_date = CURRENT_DATE, last_request = NOW()
  WHERE t.user_id = p_user_id;
  RETURN QUERY SELECT true, v_count + 1, v_reset;
END;
$$;

CREATE OR REPLACE FUNCTION public.refund_prd_usage(p_user_id UUID)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE prd_usage_tracking SET usage_count = GREATEST(usage_count - 1, 0)
  WHERE user_id = p_user_id AND usage_date = CURRENT_DATE;
$$;

REVOKE EXECUTE ON FUNCTION public.refund_prd_usage(uuid), public.check_and_increment_prd_usage(uuid, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refund_prd_usage(uuid), public.check_and_increment_prd_usage(uuid, integer)
  TO service_role;
