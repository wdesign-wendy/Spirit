begin;
-- Private per-account storage for generated sentence audio. Needs 202611030002 (is_authorized). No other bucket, policy or table is touched; safe to re-run.
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
 values('spirit-audio','spirit-audio',false,2097152,array['audio/mpeg'])
 on conflict(id) do update set public=false,file_size_limit=excluded.file_size_limit,allowed_mime_types=excluded.allowed_mime_types;

-- Object name: <uid>/<ko|en>-<voice>-<sha256 of the sentence>.mp3. Files are never overwritten, so there is no UPDATE policy.
drop policy if exists spirit_audio_select_own on storage.objects;
drop policy if exists spirit_audio_insert_own on storage.objects;
drop policy if exists spirit_audio_delete_own on storage.objects;
create policy spirit_audio_select_own on storage.objects for select to authenticated using (
 bucket_id='spirit-audio' and (storage.foldername(name))[1]=(select auth.uid())::text and (select spirit_private.is_authorized()));
create policy spirit_audio_insert_own on storage.objects for insert to authenticated with check (
 bucket_id='spirit-audio' and (storage.foldername(name))[1]=(select auth.uid())::text
 and name ~ '^[0-9a-f-]{36}/(ko|en)-[A-Za-z0-9-]{1,64}-[0-9a-f]{64}\.mp3$' and (select spirit_private.is_authorized()));
create policy spirit_audio_delete_own on storage.objects for delete to authenticated using (
 bucket_id='spirit-audio' and (storage.foldername(name))[1]=(select auth.uid())::text and (select spirit_private.is_authorized()));
commit;
