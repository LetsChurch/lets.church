import { IconSend } from '@tabler/icons-react';
import { useRef, useState } from 'react';

import { cn } from '@/util/cn';

type CommentInputProps = {
  /** Resolves when the comment is posted; rejects to keep the text. */
  onSubmit: (text: string) => Promise<unknown>;
  placeholder?: string;
  disabled?: boolean;
  isPending?: boolean;
  errorMessage?: string | null;
  onErrorDismiss?: () => void;
};

export function CommentInput({
  onSubmit,
  placeholder = 'Add a comment',
  disabled = false,
  isPending = false,
  errorMessage,
  onErrorDismiss,
}: CommentInputProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // Set while a submit is in flight, so a repeated Cmd/Ctrl+Enter can't post
  // the same comment twice (the text stays until it's posted).
  const submittingRef = useRef(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const displayError = errorMessage ?? localError;

  const handleSubmit = async () => {
    if (submittingRef.current || isPending) return;
    const commentText = textareaRef.current?.value ?? '';
    if (!commentText.trim()) {
      setLocalError('Comment cannot be empty');
      return;
    }

    submittingRef.current = true;
    try {
      await onSubmit(commentText);
    } catch {
      // Not posted (rate limited, a network error): keep the text so it can
      // be sent again. The caller shows the error.
      return;
    } finally {
      submittingRef.current = false;
    }
    // Clear only once it's posted.
    if (textareaRef.current?.value === commentText) {
      textareaRef.current.value = '';
    }
    setLocalError(null);
  };

  const handleChange = () => {
    if (displayError) {
      setLocalError(null);
      onErrorDismiss?.();
    }
  };

  return (
    <div>
      <div
        className={cn(
          'relative flex items-start gap-1 rounded-[24px] border border-gray-950/10 bg-gray-950/5 pr-2 pl-3 dark:border-white/10 dark:bg-white/5',
        )}
      >
        <textarea
          ref={textareaRef}
          onChange={handleChange}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSubmit();
            }
          }}
          placeholder={placeholder}
          disabled={disabled}
          className={cn(
            'field-sizing-content flex-1 resize-none overflow-hidden border-0 bg-transparent px-1 py-2 text-primary text-sm placeholder-gray-500 outline-none disabled:cursor-not-allowed disabled:opacity-50 dark:placeholder-zinc-400',
          )}
          rows={1}
        />
        <button
          type="submit"
          onClick={() => void handleSubmit()}
          disabled={isPending || disabled}
          className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full backdrop-blur-sm transition-all hover:bg-gray-950/10 disabled:cursor-not-allowed disabled:opacity-30 dark:hover:bg-white/10"
          aria-label="Send comment"
        >
          <IconSend
            size={20}
            className="text-primary opacity-60"
            strokeWidth={1.5}
          />
        </button>
      </div>
      {displayError ? (
        <div className="mt-2 rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-sm text-red-400">
          {displayError}
        </div>
      ) : null}
    </div>
  );
}
