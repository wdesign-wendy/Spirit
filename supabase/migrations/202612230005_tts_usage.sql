begin;
-- AI voice monthly character budget. No existing table or row is modified; safe to re-run.
create table if not exists public.spirit_tts_usage (
 month date primary key,
 characters integer not null default 0 check (characters>=0)
);
alter table public.spirit_tts_usage enable row level security;
revoke all on public.spirit_tts_usage from public, anon, authenticated;

-- Google bills per calendar month in Pacific time; 1,000,000 characters are free, we stop at 900,000.
-- The per-call limit (4500) also caps the first insert of a month; later calls are capped by the atomic WHERE.
create or replace function public.spirit_reserve_tts(char_count integer) returns boolean
language plpgsql security definer set search_path='' as $$
begin
 if char_count is null or char_count<1 or char_count>4500 then raise exception 'Invalid character count' using errcode='22023'; end if;
 insert into public.spirit_tts_usage as u(month,characters)
  values(date_trunc('month',now() at time zone 'America/Los_Angeles')::date,char_count)
  on conflict(month) do update set characters=u.characters+excluded.characters
   where u.characters+excluded.characters<=900000;
 return found;
end;
$$;
revoke all on function public.spirit_reserve_tts(integer) from public, anon, authenticated;
grant execute on function public.spirit_reserve_tts(integer) to service_role;
commit;
