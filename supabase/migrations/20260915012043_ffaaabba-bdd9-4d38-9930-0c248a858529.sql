
CREATE POLICY "Signed-in users can read lab guide images"
  ON storage.objects FOR SELECT TO authenticated
  USING (bucket_id = 'lab-guides');
