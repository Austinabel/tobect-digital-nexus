-- The Jiji advert a product was imported from (or last refreshed from), so a
-- later refresh finds the right product even if it was renamed on the site.
alter table public.products add column if not exists jiji_url text check (jiji_url is null or jiji_url ~ '^https://jiji\.ng/');
create index if not exists products_jiji_url_idx on public.products (jiji_url) where jiji_url is not null;
