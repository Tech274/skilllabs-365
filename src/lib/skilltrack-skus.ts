import { supabase } from "@/integrations/supabase/client";

export interface SkuMapping {
  id: string;
  sku: string;
  certification_slug: string | null;
  lab_template_id: string | null;
  access_template_id: string | null;
  label: string | null;
  note: string | null;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface SkuMappingInput {
  id?: string;
  sku: string;
  certification_slug?: string | null;
  lab_template_id?: string | null;
  access_template_id?: string | null;
  label?: string | null;
  note?: string | null;
  active?: boolean;
}

export async function listSkuMappings(): Promise<SkuMapping[]> {
  const { data, error } = await supabase
    .from("skilltrack_sku_map")
    .select("*")
    .order("sku");
  if (error) throw error;
  return (data ?? []) as SkuMapping[];
}

export async function upsertSkuMapping(input: SkuMappingInput) {
  const { data: u } = await supabase.auth.getUser();
  const payload = {
    ...input,
    sku: input.sku.trim(),
    certification_slug: input.certification_slug?.trim() || null,
    lab_template_id: input.lab_template_id || null,
    access_template_id: input.access_template_id || null,
    label: input.label?.trim() || null,
    note: input.note?.trim() || null,
    created_by: input.id ? undefined : u?.user?.id,
  };
  const { data, error } = await supabase
    .from("skilltrack_sku_map")
    .upsert(payload, { onConflict: "id" })
    .select()
    .single();
  if (error) throw error;
  return data as SkuMapping;
}

export async function deleteSkuMapping(id: string) {
  const { error } = await supabase.from("skilltrack_sku_map").delete().eq("id", id);
  if (error) throw error;
}

/** Index mappings by lower-cased SKU for quick lookup. */
export function indexBySku(rows: SkuMapping[]): Record<string, SkuMapping> {
  const out: Record<string, SkuMapping> = {};
  for (const r of rows) out[r.sku.trim().toLowerCase()] = r;
  return out;
}

export function lookupSku(rows: SkuMapping[], sku?: string | null): SkuMapping | null {
  if (!sku) return null;
  const key = sku.trim().toLowerCase();
  return rows.find((r) => r.sku.trim().toLowerCase() === key && r.active) ?? null;
}
