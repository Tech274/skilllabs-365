create table if not exists public.lab_template_secrets (
  id uuid primary key default gen_random_uuid(),
  lab_template_id uuid not null references public.lab_templates(id) on delete cascade,
  label text not null,
  secret_value text not null,
  hint text,
  sort_order int not null default 0,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.lab_template_folders (
  id uuid primary key default gen_random_uuid(),
  lab_template_id uuid not null references public.lab_templates(id) on delete cascade,
  path text not null,
  description text,
  sort_order int not null default 0,
  created_by uuid,
  created_at timestamptz not null default now()
);

create table if not exists public.lab_folder_notes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  lab_template_id uuid not null references public.lab_templates(id) on delete cascade,
  path text not null,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_lab_template_secrets_lab on public.lab_template_secrets(lab_template_id);
create index if not exists idx_lab_template_folders_lab on public.lab_template_folders(lab_template_id);
create index if not exists idx_lab_folder_notes_user_lab on public.lab_folder_notes(user_id, lab_template_id);

grant select, insert, update, delete on public.lab_template_secrets to authenticated;
grant all on public.lab_template_secrets to service_role;
grant select, insert, update, delete on public.lab_template_folders to authenticated;
grant all on public.lab_template_folders to service_role;
grant select, insert, update, delete on public.lab_folder_notes to authenticated;
grant all on public.lab_folder_notes to service_role;

alter table public.lab_template_secrets enable row level security;
alter table public.lab_template_folders enable row level security;
alter table public.lab_folder_notes enable row level security;

drop policy if exists "Admins manage lab secrets" on public.lab_template_secrets;
create policy "Admins manage lab secrets" on public.lab_template_secrets
  for all to authenticated
  using (public.is_platform_admin(auth.uid()))
  with check (public.is_platform_admin(auth.uid()));

drop policy if exists "Assigned learners read lab secrets" on public.lab_template_secrets;
create policy "Assigned learners read lab secrets" on public.lab_template_secrets
  for select to authenticated
  using (public.user_can_access_lab_template(auth.uid(), lab_template_id));

drop policy if exists "Admins manage lab folders" on public.lab_template_folders;
create policy "Admins manage lab folders" on public.lab_template_folders
  for all to authenticated
  using (public.is_platform_admin(auth.uid()))
  with check (public.is_platform_admin(auth.uid()));

drop policy if exists "Assigned learners read lab folders" on public.lab_template_folders;
create policy "Assigned learners read lab folders" on public.lab_template_folders
  for select to authenticated
  using (public.user_can_access_lab_template(auth.uid(), lab_template_id));

drop policy if exists "Learners manage own folder notes" on public.lab_folder_notes;
create policy "Learners manage own folder notes" on public.lab_folder_notes
  for all to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "Admins read folder notes" on public.lab_folder_notes;
create policy "Admins read folder notes" on public.lab_folder_notes
  for select to authenticated
  using (public.is_platform_admin(auth.uid()));