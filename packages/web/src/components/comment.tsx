import { IconThumbDown, IconThumbUp } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useState } from 'react';

import { Avatar } from '@/components/avatar';
import { CommentInput } from '@/components/comment-input';
import { useIsLoggedIn } from '@/hooks/use-is-logged-in';
import { seekTo } from '@/stores/player';
import { offerPush } from '@/stores/push-prompt';
import { useTRPC } from '@/trpc/react';
import { cn } from '@/util/cn';

import LcButton from './lc-button';

const TIMESTAMP_RE = /\b(\d{1,2}:\d{2}(?::\d{2})?)\b/g;

function tsToSeconds(ts: string): number {
  const parts = ts.split(':').map(Number);
  return parts.length === 3
    ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : parts[0] * 60 + parts[1];
}

function renderWithTimestamps(
  text: string,
  lengthSeconds?: number | null,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;

  // matchAll owns its own iterator, so an out-of-range timestamp (skipped via
  // `continue`) can't stall the loop the way a manual exec()+continue does — a
  // comment timestamp exceeding the media length previously spun an infinite
  // loop and froze every viewer's tab. Out-of-range timestamps are left in
  // place (last is not advanced), so they render as plain text.
  for (const m of text.matchAll(TIMESTAMP_RE)) {
    const index = m.index;
    const seconds = tsToSeconds(m[0]);
    if (lengthSeconds != null && seconds > lengthSeconds) continue;
    if (index > last) nodes.push(text.slice(last, index));
    const ts = m[0];
    const s = seconds;
    nodes.push(
      <a
        key={index}
        href={`#t=${s}`}
        onClick={(e) => {
          e.preventDefault();
          seekTo(s);
        }}
        className="text-brand hover:text-brand cursor-pointer underline decoration-dotted dark:text-white dark:hover:text-white"
      >
        {ts}
      </a>,
    );
    last = index + m[0].length;
  }

  if (nodes.length === 0) return [text];
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

type CommentProps = {
  comment: {
    id: string;
    text: string;
    createdAt: Date;
    author: {
      id: string;
      username: string;
      fullName: string | null;
      avatarUrl: string | null;
    };
    likeCount: number;
    replyCount?: number;
    userRating: 'LIKE' | 'DISLIKE' | null;
  };
  mediaId: string;
  lengthSeconds?: number | null;
  onLoginRequired: () => void;
  canParticipate?: boolean;
  onParticipationRequired?: () => void;
  isReply?: boolean;
};

export function Comment({
  comment,
  mediaId,
  lengthSeconds,
  onLoginRequired,
  canParticipate = true,
  onParticipationRequired = onLoginRequired,
  isReply = false,
}: CommentProps) {
  const isLoggedIn = useIsLoggedIn();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [showReplies, setShowReplies] = useState(false);
  const [showReplyInput, setShowReplyInput] = useState(false);

  const { data: replies } = useQuery({
    ...trpc.media.getReplies.queryOptions({ commentId: comment.id }),
    enabled: showReplies && !isReply,
  });

  const rateCommentMutation = useMutation({
    mutationFn: trpc.media.rateComment.mutationOptions().mutationFn,
    onMutate: async (variables) => {
      // Only perform optimistic update if user is logged in
      if (!isLoggedIn) {
        return { previousComments: undefined };
      }

      const queryKey = trpc.media.getComments.queryKey({
        mediaId,
      });

      await queryClient.cancelQueries({ queryKey });
      const previousComments = queryClient.getQueryData(queryKey);

      type CommentData = CommentProps['comment'];

      // Optimistically update the cache
      queryClient.setQueriesData(
        { queryKey },
        (old: CommentData[] | undefined) => {
          if (!old) return old;
          return old.map((c) => {
            if (c.id !== comment.id) return c;

            const result = { ...c };
            if (c.userRating === variables.rating) {
              result.likeCount = Math.max(0, c.likeCount - 1);
              result.userRating = null;
            } else if (c.userRating === null) {
              if (variables.rating === 'LIKE') {
                result.likeCount = c.likeCount + 1;
              }
              result.userRating = variables.rating;
            } else {
              if (c.userRating === 'LIKE') {
                result.likeCount = Math.max(0, c.likeCount - 1);
              }
              if (variables.rating === 'LIKE') {
                result.likeCount = c.likeCount + 1;
              }
              result.userRating = variables.rating;
            }
            return result;
          });
        },
      );

      return { previousComments };
    },
    onError: (_error, _variables, context) => {
      if (context?.previousComments) {
        queryClient.setQueryData(
          trpc.media.getComments.queryKey({ mediaId }),
          context.previousComments,
        );
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({
        queryKey: trpc.media.getComments.queryKey({ mediaId }),
      });
    },
  });

  const [replyError, setReplyError] = useState<string | null>(null);
  const createReplyMutation = useMutation({
    mutationFn: trpc.media.createComment.mutationOptions().mutationFn,
    onError: (error) => setReplyError(error.message),
    onSuccess: () => {
      setReplyError(null);
      offerPush('comment');
      setShowReplyInput(false);
      queryClient.invalidateQueries({
        queryKey: trpc.media.getComments.queryKey({ mediaId }),
      });
      queryClient.invalidateQueries({
        queryKey: trpc.media.getReplies.queryKey({ commentId: comment.id }),
      });
      // Auto-show replies after posting
      setShowReplies(true);
    },
  });

  const handleRate = (rating: 'LIKE' | 'DISLIKE') => {
    if (!isLoggedIn) {
      onLoginRequired();
      return;
    }
    if (!canParticipate) {
      onParticipationRequired();
      return;
    }

    rateCommentMutation.mutate({
      commentId: comment.id,
      rating,
    });
  };

  const handleReplyClick = () => {
    if (!isLoggedIn) {
      onLoginRequired();
      return;
    }
    if (!canParticipate) {
      onParticipationRequired();
      return;
    }
    setShowReplyInput(!showReplyInput);
  };

  const handleSubmitReply = (text: string) =>
    createReplyMutation.mutateAsync({
      mediaId,
      text,
      replyingToId: comment.id,
    });

  const timeAgo = new Date(comment.createdAt).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });

  return (
    <div className="flex gap-3">
      <Avatar
        src={comment.author.avatarUrl}
        alt={comment.author.username}
        className="size-8 shrink-0"
        fallbackClassName="text-xs"
      />

      <div className="flex-1 overflow-hidden">
        <div className="mb-1 flex items-baseline gap-2">
          <span className="text-primary text-sm font-medium">
            {comment.author.fullName || `@${comment.author.username}`}
          </span>
          <span className="text-primary/50 text-xs">{timeAgo}</span>
        </div>

        <p className="text-primary/90 mb-2 text-sm leading-relaxed wrap-break-word whitespace-pre-wrap">
          {renderWithTimestamps(comment.text, lengthSeconds)}
        </p>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => handleRate('LIKE')}
            className={cn(
              'flex items-center gap-1 rounded-lg px-2 py-1 transition-colors hover:bg-gray-950/5 dark:hover:bg-white/5',
              comment.userRating === 'LIKE' &&
                'bg-gray-950/10 dark:bg-white/10',
            )}
          >
            <IconThumbUp size={14} className="text-primary/70" />
            <span className="text-primary/70 text-xs">{comment.likeCount}</span>
          </button>

          <button
            type="button"
            onClick={() => handleRate('DISLIKE')}
            className={cn(
              'flex items-center gap-1 rounded-lg px-2 py-1 transition-colors hover:bg-gray-950/5 dark:hover:bg-white/5',
              comment.userRating === 'DISLIKE' &&
                'bg-gray-950/10 dark:bg-white/10',
            )}
          >
            <IconThumbDown size={14} className="text-primary/70" />
          </button>

          {!isReply ? (
            <button
              type="button"
              onClick={handleReplyClick}
              className="text-primary/70 hover:text-primary rounded-lg px-2 py-1 text-xs transition-colors hover:bg-gray-950/5 dark:hover:bg-white/5"
            >
              Reply
            </button>
          ) : null}

          {comment.replyCount && comment.replyCount > 0 && !isReply ? (
            <button
              type="button"
              onClick={() => setShowReplies(!showReplies)}
              className="rounded-lg px-2 py-1 text-xs text-indigo-400 transition-colors hover:bg-gray-950/5 dark:hover:bg-white/5"
            >
              {showReplies ? 'Hide' : 'View'} {comment.replyCount}{' '}
              {comment.replyCount === 1 ? 'reply' : 'replies'}
            </button>
          ) : null}
        </div>

        {showReplyInput ? (
          <div className="mt-4">
            <CommentInput
              onSubmit={handleSubmitReply}
              placeholder="Write a reply..."
              isPending={createReplyMutation.isPending}
              errorMessage={replyError}
              onErrorDismiss={() => setReplyError(null)}
            />
            <div className="mt-2 flex justify-end">
              <LcButton onClick={() => setShowReplyInput(false)}>
                Cancel
              </LcButton>
            </div>
          </div>
        ) : null}

        {showReplies && replies ? (
          <div className="mt-4 space-y-4">
            {replies.map((reply: CommentProps['comment']) => (
              <Comment
                key={reply.id}
                comment={reply}
                mediaId={mediaId}
                lengthSeconds={lengthSeconds}
                onLoginRequired={onLoginRequired}
                canParticipate={canParticipate}
                onParticipationRequired={onParticipationRequired}
                isReply
              />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
