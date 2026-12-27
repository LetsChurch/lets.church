import { useQuery } from '@tanstack/react-query';
import { Fragment, type ReactNode, useState } from 'react';

import { LcModal, ModalHeader } from '@/components/lc-modal';
import { Alert, Badge, Checkbox, Loader, Text } from '@/components/ui';
import { useTRPC } from '@/trpc/react';
import type { RouterOutputs } from '@/trpc/types';
import { cn } from '@/util/cn';
import { formatTime } from '@/util/format';

type Trace = RouterOutputs['dashboard']['admin']['transcriptSteps']['get'];
type Step = Trace['steps'][number]['step'];
type Word = Trace['paragraphs'][number]['words'][number];

const STEPS: Record<
  Step,
  { label: string; description: string; color: string }
> = {
  sentences: {
    label: 'Sentence splitting',
    description:
      'From the speech model’s own output to the published transcript: wtpsplit’s sentence ends and capitals.',
    color: 'bg-blue-500/20 decoration-blue-600 dark:decoration-blue-400',
  },
  stumbles: {
    label: 'Hesitations',
    description: '“Um”, and small words said twice: “in in the church”.',
    color: 'bg-yellow-500/25 decoration-yellow-600 dark:decoration-yellow-400',
  },
  breaks: {
    label: 'False breaks',
    description:
      'Periods Transcribe 2 put at a pause, removed by the punctuation model.',
    color: 'bg-orange-500/25 decoration-orange-600 dark:decoration-orange-400',
  },
  citations: {
    label: 'Bible citations',
    description: 'A chapter and verse joined: “3 28” to “3:28”.',
    color: 'bg-teal-500/25 decoration-teal-600 dark:decoration-teal-400',
  },
  'touch-up': {
    label: 'Luna touch-up',
    description: 'Punctuation and capitals corrected by the language model.',
    color: 'bg-purple-500/20 decoration-purple-600 dark:decoration-purple-400',
  },
  misheard: {
    label: 'Misheard words',
    description:
      'Words the speech model got wrong, replaced by the language model.',
    color: 'bg-pink-500/25 decoration-pink-600 dark:decoration-pink-400',
  },
  retranscription: {
    label: 'Retranscription',
    description:
      'Words replaced in Whisper’s transcript with those of Transcribe 2.',
    color: 'bg-red-500/20 decoration-red-600 dark:decoration-red-400',
  },
};

/**
 * Site-admin modal on the upload page: the transcript, with what each
 * processing step changed in its own color. Reads it only while open.
 */
export function TranscriptStepsModal({
  uploadId,
  open,
  onClose,
}: {
  uploadId: string;
  open: boolean;
  onClose: () => void;
}) {
  return (
    <LcModal.Root
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
    >
      <LcModal.Portal>
        <LcModal.Backdrop />
        <LcModal.Popup size="2xl">
          <ModalHeader title="Transcript steps" className="pb-1" />
          <LcModal.Description>
            What each processing step changed in the transcript, in its own
            color. The old text is crossed out before the new.
          </LcModal.Description>
          <div className="flex flex-col gap-4 pt-4">
            <Transcript uploadId={uploadId} />
          </div>
        </LcModal.Popup>
      </LcModal.Portal>
    </LcModal.Root>
  );
}

function Transcript({ uploadId }: { uploadId: string }) {
  const trpc = useTRPC();
  const { data, error, isPending } = useQuery(
    trpc.dashboard.admin.transcriptSteps.get.queryOptions(
      { uploadId },
      { retry: false },
    ),
  );
  const [hidden, setHidden] = useState<ReadonlySet<Step>>(new Set());
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [showOld, setShowOld] = useState(true);

  if (isPending) return <Loader />;
  if (error) {
    return (
      <Alert color="red" title="The steps couldn’t be read">
        {error.message}
      </Alert>
    );
  }

  const shown = data.steps.map(({ step }) => !hidden.has(step));
  const paragraphs = onlyChanged
    ? data.paragraphs.filter((p) =>
        p.words.some((w) => w.changes.some((c) => shown[c.step])),
      )
    : data.paragraphs;

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Badge color="gray">{data.engine ?? 'whisper'}</Badge>
        {data.language ? <Badge color="gray">{data.language}</Badge> : null}
      </div>
      {data.paragraphs.length === 0 ? (
        <Alert color="gray">This upload has no transcript.</Alert>
      ) : data.steps.length === 0 ? (
        <Alert color="gray">
          Nothing was kept of the steps behind this transcript, so it’s shown
          without changes.
        </Alert>
      ) : (
        <section
          aria-label="Steps"
          className="border-fancy-pants -mx-6 flex flex-col gap-3 border-x-0 bg-white px-6 py-4 md:sticky md:-top-6 md:z-10 dark:bg-zinc-900"
        >
          <ul className="flex flex-col gap-2">
            {data.steps.map(({ step, changes }) => (
              <li key={step}>
                <Checkbox
                  checked={!hidden.has(step)}
                  onChange={() =>
                    setHidden((old) => {
                      const next = new Set(old);
                      if (!next.delete(step)) next.add(step);
                      return next;
                    })
                  }
                  label={
                    <>
                      <span
                        className={cn(
                          'rounded-xs px-1 underline decoration-2 underline-offset-4',
                          STEPS[step].color,
                        )}
                      >
                        {STEPS[step].label}
                      </span>{' '}
                      {changes.toLocaleString('en-US')}{' '}
                      {changes === 1 ? 'change' : 'changes'}
                    </>
                  }
                  description={STEPS[step].description}
                />
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            <Checkbox
              label="Show the old text"
              checked={showOld}
              onChange={() => setShowOld(!showOld)}
            />
            <Checkbox
              label="Only paragraphs with changes"
              checked={onlyChanged}
              onChange={() => setOnlyChanged(!onlyChanged)}
            />
          </div>
        </section>
      )}
      {onlyChanged && paragraphs.length === 0 ? (
        <Text c="dimmed">No paragraph was changed by these steps.</Text>
      ) : null}
      <div className="flex max-w-prose flex-col gap-4 leading-8">
        {paragraphs.map((p) => (
          <div key={p.id}>
            <Text size="xs" c="dimmed">
              {formatTime(p.start * 1000)}
              {p.speaker ? ` · ${p.speaker}` : ''}
            </Text>
            <p dir="auto">{renderWords(p.words, data.steps, shown, showOld)}</p>
          </div>
        ))}
      </div>
    </>
  );
}

/** The words, unchanged ones as plain text: a sermon has thousands. */
function renderWords(
  words: Word[],
  steps: Trace['steps'],
  shown: boolean[],
  showOld: boolean,
): ReactNode[] {
  const out: ReactNode[] = [];
  let plain = '';
  for (const [i, { text, changes }] of words.entries()) {
    const visible = changes.flatMap((change) => {
      const step = steps[change.step]?.step;
      return step && shown[change.step] ? [{ ...change, id: step }] : [];
    });
    const last = visible.at(-1);
    if (!last) {
      if (text) plain += `${text} `;
      continue;
    }
    if (plain) out.push(plain);
    plain = '';
    out.push(
      <Fragment key={i}>
        {showOld || !text
          ? visible.map((c) =>
              c.from ? (
                <Fragment key={c.step}>
                  <del
                    title={STEPS[c.id].label}
                    className={cn(
                      'rounded-xs px-0.5 line-through decoration-2',
                      STEPS[c.id].color,
                    )}
                  >
                    {c.from}
                  </del>{' '}
                </Fragment>
              ) : null,
            )
          : null}
        {text ? (
          <ins
            title={visible.map((c) => STEPS[c.id].label).join(', ')}
            className={cn(
              'rounded-xs px-0.5 underline decoration-2 underline-offset-4',
              STEPS[last.id].color,
            )}
          >
            {text}
          </ins>
        ) : null}{' '}
      </Fragment>,
    );
  }
  if (plain) out.push(plain);
  return out;
}
