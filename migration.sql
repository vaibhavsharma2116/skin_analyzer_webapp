-- 1. Add metadata column to articles table to store dynamic UI fields
ALTER TABLE public.articles
ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 2. Create the expert_answers table
CREATE TABLE IF NOT EXISTS public.expert_answers (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  expert_id TEXT NOT NULL, -- references expert slug/id
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  likes INTEGER NOT NULL DEFAULT 0,
  comments INTEGER NOT NULL DEFAULT 0,
  days_ago TEXT NOT NULL DEFAULT 'Just now',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Set permissions for expert_answers
GRANT SELECT ON public.expert_answers TO anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.expert_answers TO authenticated;
GRANT ALL ON public.expert_answers TO service_role;

ALTER TABLE public.expert_answers ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Anyone can view expert answers"
  ON public.expert_answers FOR SELECT
  USING (true);

CREATE POLICY "Admins can insert expert answers"
  ON public.expert_answers FOR INSERT
  TO authenticated
  WITH CHECK (private.has_role(auth.uid(), 'admin'::public.app_role));

CREATE POLICY "Admins can update expert answers"
  ON public.expert_answers FOR UPDATE
  TO authenticated
  USING (private.has_role(auth.uid(), 'admin'::public.app_role))
  WITH CHECK (private.has_role(auth.uid(), 'admin'::public.app_role));

CREATE POLICY "Admins can delete expert answers"
  ON public.expert_answers FOR DELETE
  TO authenticated
  USING (private.has_role(auth.uid(), 'admin'::public.app_role));
