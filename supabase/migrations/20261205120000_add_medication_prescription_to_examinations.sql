ALTER TABLE public.examinations
ADD COLUMN IF NOT EXISTS medication_prescription TEXT;
