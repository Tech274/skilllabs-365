ALTER TABLE public.lab_templates
  ADD COLUMN IF NOT EXISTS gallery_image_id text,
  ADD COLUMN IF NOT EXISTS gallery_image_label text;