drop index if exists public.products_jiji_url_idx;
alter table public.products drop column if exists jiji_url;
