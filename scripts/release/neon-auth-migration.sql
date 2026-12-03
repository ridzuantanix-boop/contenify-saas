BEGIN;
ALTER TABLE affimatik_auth.users ADD COLUMN IF NOT EXISTS signup_referral_code text;
CREATE UNIQUE INDEX IF NOT EXISTS affimatik_auth_users_email_lower_unique
  ON affimatik_auth.users (lower(email)) WHERE email IS NOT NULL;

CREATE TABLE IF NOT EXISTS affimatik_auth.action_tokens (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES affimatik_auth.users(id) ON DELETE CASCADE,
  purpose text NOT NULL CHECK (purpose IN ('verify', 'reset')),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS affimatik_auth_action_tokens_user_created
  ON affimatik_auth.action_tokens (user_id, purpose, created_at DESC);

CREATE OR REPLACE FUNCTION affimatik_auth.register_pending_user(
  p_id uuid, p_email text, p_password_hash text, p_full_name text, p_whatsapp text, p_referral_code text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, affimatik_auth AS $$
DECLARE result jsonb;
BEGIN
  INSERT INTO affimatik_auth.users(id, email, encrypted_password, signup_referral_code)
    VALUES (p_id, lower(trim(p_email)), p_password_hash, nullif(trim(p_referral_code),''));
  SELECT public.provision_pending_checkout_account_atomic(
    p_id, lower(trim(p_email)), p_full_name, p_whatsapp) INTO result;
  IF result->>'success' IS DISTINCT FROM 'true' OR result->>'workspace_id' IS NULL THEN
    RAISE EXCEPTION 'Account provisioning failed';
  END IF;
  RETURN result;
END; $$;
REVOKE ALL ON FUNCTION affimatik_auth.register_pending_user(uuid,text,text,text,text,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION affimatik_auth.consume_action_token(
  p_hash text, p_purpose text, p_new_password_hash text DEFAULT NULL
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, affimatik_auth AS $$
DECLARE target_user uuid; account_row record;
BEGIN
  UPDATE affimatik_auth.action_tokens SET consumed_at = now()
    WHERE token_hash = p_hash AND purpose = p_purpose AND consumed_at IS NULL
      AND expires_at > now()
    RETURNING user_id INTO target_user;
  IF target_user IS NULL THEN RETURN false; END IF;
  IF p_purpose = 'verify' THEN
    UPDATE affimatik_auth.users SET email_confirmed_at = coalesce(email_confirmed_at, now())
      WHERE id = target_user;
    SELECT u.email, u.signup_referral_code, p.full_name, p.whatsapp INTO account_row
      FROM affimatik_auth.users u JOIN public.profiles p ON p.id = u.id WHERE u.id = target_user;
    PERFORM public.provision_verified_account_atomic(target_user, account_row.email,
      coalesce(account_row.full_name,''), coalesce(account_row.whatsapp,''), account_row.signup_referral_code);
  ELSIF p_purpose = 'reset' AND p_new_password_hash IS NOT NULL THEN
    UPDATE affimatik_auth.users SET encrypted_password = p_new_password_hash
      WHERE id = target_user;
  ELSE
    RAISE EXCEPTION 'Invalid token action';
  END IF;
  RETURN true;
END; $$;
REVOKE ALL ON FUNCTION affimatik_auth.consume_action_token(text,text,text) FROM PUBLIC;
COMMIT;
