-- Bot persistent state tables (pending confirmations, webhook deduplication, and user preferences)

-- 1. Pending confirmation cards (expenses and budgets awaiting user click)
CREATE TABLE public.bot_pending_actions (
  id TEXT NOT NULL,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  telegram_chat_id BIGINT NOT NULL,
  action_type TEXT NOT NULL CHECK (action_type IN ('expense', 'budget')),
  payload JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX bot_pending_actions_user_expires_idx
  ON public.bot_pending_actions (user_id, expires_at);

ALTER TABLE public.bot_pending_actions ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.bot_pending_actions TO authenticated;

CREATE POLICY "Users can view own pending actions"
  ON public.bot_pending_actions
  FOR SELECT
  TO authenticated
  USING ((SELECT auth.uid()) = user_id);

CREATE POLICY "Users can insert own pending actions"
  ON public.bot_pending_actions
  FOR INSERT
  TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

CREATE POLICY "Users can update own pending actions"
  ON public.bot_pending_actions
  FOR UPDATE
  TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

CREATE POLICY "Users can delete own pending actions"
  ON public.bot_pending_actions
  FOR DELETE
  TO authenticated
  USING ((SELECT auth.uid()) = user_id);

CREATE TRIGGER update_bot_pending_actions_updated_at
  BEFORE UPDATE ON public.bot_pending_actions
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();

-- 2. Processed webhook events (email and push notification deduplication)
CREATE TABLE public.bot_processed_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('email', 'notification')),
  event_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, source, event_key)
);

CREATE INDEX bot_processed_events_user_created_idx
  ON public.bot_processed_events (user_id, created_at);

ALTER TABLE public.bot_processed_events ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.bot_processed_events TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.bot_processed_events_id_seq TO authenticated;

CREATE POLICY "Users can view own processed events"
  ON public.bot_processed_events
  FOR SELECT
  TO authenticated
  USING ((SELECT auth.uid()) = user_id);

CREATE POLICY "Users can insert own processed events"
  ON public.bot_processed_events
  FOR INSERT
  TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

CREATE POLICY "Users can update own processed events"
  ON public.bot_processed_events
  FOR UPDATE
  TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

CREATE POLICY "Users can delete own processed events"
  ON public.bot_processed_events
  FOR DELETE
  TO authenticated
  USING ((SELECT auth.uid()) = user_id);

-- 3. Per-chat bot preferences (e.g., selected TTS voice)
CREATE TABLE public.bot_preferences (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  telegram_chat_id BIGINT NOT NULL,
  voice_id TEXT NOT NULL DEFAULT 'pt-BR-FranciscaNeural',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, telegram_chat_id)
);

ALTER TABLE public.bot_preferences ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.bot_preferences TO authenticated;

CREATE POLICY "Users can view own bot preferences"
  ON public.bot_preferences
  FOR SELECT
  TO authenticated
  USING ((SELECT auth.uid()) = user_id);

CREATE POLICY "Users can insert own bot preferences"
  ON public.bot_preferences
  FOR INSERT
  TO authenticated
  WITH CHECK ((SELECT auth.uid()) = user_id);

CREATE POLICY "Users can update own bot preferences"
  ON public.bot_preferences
  FOR UPDATE
  TO authenticated
  USING ((SELECT auth.uid()) = user_id)
  WITH CHECK ((SELECT auth.uid()) = user_id);

CREATE POLICY "Users can delete own bot preferences"
  ON public.bot_preferences
  FOR DELETE
  TO authenticated
  USING ((SELECT auth.uid()) = user_id);

CREATE TRIGGER update_bot_preferences_updated_at
  BEFORE UPDATE ON public.bot_preferences
  FOR EACH ROW
  EXECUTE FUNCTION public.update_updated_at_column();
