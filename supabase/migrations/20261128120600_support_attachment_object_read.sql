-- Support chat (#680): the bucket's read policy follows the attachment table's rule, so an image an
-- operator has not sent is not the conversation owner's to read at the Storage API either.
--
-- Every image of a conversation is named under its owner's folder, whoever uploaded it
-- (stage_support_attachment in 20261128120400_support_chat_optional_arguments.sql), and the read
-- policy of 20261128120200_support_attachments.sql let the owner read their whole folder. So an
-- image an operator staged and never sent, or removed while its Storage delete was pending or had
-- failed (discardAttachment in src/lib/support/attachment-store.ts only logs that failure, and the
-- sweep runs daily), was the owner's to list and download with their own session, though
-- support_attachments_select hides exactly those rows from them, and the object row names the
-- operator's user id in owner_id, which the column grants keep from users.
--
-- The owner's branch now asks about the row that names the object: theirs, and sent or uploaded by
-- them, the same rule as support_attachments_select. An object no row names (a removed image whose
-- bytes are still there) is nobody's but the operators'. Security definer because the policy runs
-- as the caller, who cannot read uploader_id; like support_attachment_claimed, it takes no user
-- argument and asks auth.uid() itself. The operators' branch is unchanged. Uploads keep working:
-- the uploader sees the row they insert (their own unsent row, or every row for an operator).

create function public.support_attachment_object_readable(p_object_name text)
  returns boolean
  language sql
  stable
  security definer
  set search_path = ''
as $$
  select exists (
    select 1
    from public.support_attachments a
    where a.object_name = p_object_name
      and a.owner_id = (select auth.uid())
      and (a.message_id is not null or a.uploader_id = (select auth.uid()))
  )
$$;

revoke execute on function public.support_attachment_object_readable(text) from public, anon, authenticated;
grant execute on function public.support_attachment_object_readable(text) to authenticated, service_role;

drop policy support_attachments_object_select on storage.objects;

create policy support_attachments_object_select on storage.objects
  for select
  to authenticated
  using (
    bucket_id = 'support-attachments'
    and (
      ((storage.foldername(name))[1] = (select auth.uid())::text and (select public.support_attachment_object_readable(name)))
      or (select public.is_super_admin())
    )
  );
