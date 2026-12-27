-- Stratified bake-off sample from prod (read-only). Output: TSV for
-- run_cohere_transcribe_2.py --sample. English = one random upload per channel.
with base as (
  select u.id, u.title, c.name ch, u.length_seconds len, coalesce(u.transcript_language,'en?') lang, u.channel_id
  from upload_record u join channel c on c.id=u.channel_id
  where u.deleted_at is null and u.visibility='PUBLIC' and 'AUDIO'=any(u.variants)
    and exists (select 1 from transcript_paragraph p where p.upload_record_id=u.id and p.speaker is not null)
),
en as (select distinct on (channel_id) 'en' grp,* from base where lang in ('en','en?') and len between 1500 and 4200 order by channel_id, random()),
en_pick as (select * from en order by random() limit 14),
longsvc as (select 'long' grp,* from base where lang in ('en','en?') and len > 6000 order by random() limit 3),
sv as (select 'sv' grp,* from base where lang='sv' order by random() limit 3),
he as (select 'he' grp,* from base where lang='he' order by random() limit 3),
el as (select 'el' grp,* from base where lang='el' order by random() limit 2)
select grp,id,ch,round(len),lang,title from (select * from en_pick union all select * from longsvc union all select * from sv union all select * from he union all select * from el) s;
