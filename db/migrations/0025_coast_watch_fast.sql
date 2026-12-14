-- Coast alerts went out about 40 seconds late (14.12.2026): pg_net sends its queued requests in batches and waits for a whole
-- batch to finish, and the ships request that starts every minute runs about 40 seconds, so the alert request waited behind it.
-- Now the alert request goes out through the http extension (a direct, synchronous call that does not use the pg_net queue),
-- at the start of the next check, after the row that marked the crossing was committed. The check runs every 5 seconds.
create extension if not exists http with schema extensions;

create or replace function ingest.watch_tick() returns void
language plpgsql security definer set search_path = '' as $$
declare w record; place text;
begin
  -- 1. alerts found by an earlier check (already committed, so the push function can read them)
  if exists (select 1 from ingest.push_watch where fired_at is not null and sent_at is null) then
    begin
      perform set_config('http.timeout_msec', '15000', true);
      perform extensions.http_post('https://wpnbzpulkyogdeuuqffh.supabase.co/functions/v1/push', '{"action":"watch_send"}', 'application/json');
    exception when others then
      raise log 'watch_send failed: %', sqlerrm;   -- the rows stay unsent and the next check tries again
    end;
  end if;
  -- 2. drop old requests
  delete from ingest.push_watch where fired_at is null and created_at < now() - interval '24 hours';
  delete from ingest.push_watch where sent_at is not null and sent_at < now() - interval '2 days';
  -- 3. the latest position of every watched aircraft
  for w in select pw.endpoint, pw.hex, pw.at_sea, a.lat, a.lon
           from ingest.push_watch pw join public.aircraft_live a on a.hex = pw.hex
           where pw.fired_at is null and a.lat is not null and a.lon is not null and not a.on_ground
             and a.pos_time > now() - interval '5 minutes' loop
    place := ingest.coast_place(w.lon, w.lat);
    if place = 'israel' and w.at_sea then
      update ingest.push_watch set fired_at = now() where endpoint = w.endpoint and hex = w.hex;
    elsif place = 'sea' and not w.at_sea then
      update ingest.push_watch set at_sea = true where endpoint = w.endpoint and hex = w.hex;
    elsif place = 'other' and w.at_sea then
      update ingest.push_watch set at_sea = false where endpoint = w.endpoint and hex = w.hex;
    end if;
  end loop;
end $$;
revoke all on function ingest.watch_tick() from public, anon, authenticated;

select cron.unschedule('tz-watch') where exists (select 1 from cron.job where jobname = 'tz-watch');
select cron.schedule('tz-watch', '5 seconds', 'select ingest.watch_tick()');
