import type { SVGProps } from 'react';

import { cn } from '@/util/cn';

/*
 * The player's control icons. These are media-chrome's (MIT) icons, carried
 * over unchanged when the player moved to Video.js 10 so the controls look
 * exactly as they did. Video.js components render no icons of their own.
 *
 * Like media-chrome's, each icon fills the button's content box up to 24px
 * tall and keeps its aspect ratio centered within it (`w-full h-6 max-h-full`
 * with the default `xMidYMid meet`), and is painted with `currentColor`.
 */

type IconProps = SVGProps<SVGSVGElement>;

function Icon({ viewBox, children, className, ...props }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      viewBox={viewBox}
      fill="currentColor"
      className={cn('block h-6 max-h-full w-full', className)}
      {...props}
    >
      {children}
    </svg>
  );
}

export function PlayIcon(props: IconProps) {
  return (
    <Icon viewBox="0 0 24 24" {...props}>
      <path d="m6 21 15-9L6 3v18Z" />
    </Icon>
  );
}

export function PauseIcon(props: IconProps) {
  return (
    <Icon viewBox="0 0 24 24" {...props}>
      <path d="M6 20h4V4H6v16Zm8-16v16h4V4h-4Z" />
    </Icon>
  );
}

export function VolumeIcon({
  level,
  ...props
}: IconProps & { level: 'off' | 'low' | 'medium' | 'high' }) {
  return (
    <Icon viewBox="0 0 24 24" {...props}>
      {level === 'off' ? (
        <path d="M16.5 12A4.5 4.5 0 0 0 14 8v2.18l2.45 2.45a4.22 4.22 0 0 0 .05-.63Zm2.5 0a6.84 6.84 0 0 1-.54 2.64L20 16.15A8.8 8.8 0 0 0 21 12a9 9 0 0 0-7-8.77v2.06A7 7 0 0 1 19 12ZM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25A6.92 6.92 0 0 1 14 18.7v2.06A9 9 0 0 0 17.69 19l2 2.05L21 19.73l-9-9L4.27 3ZM12 4 9.91 6.09 12 8.18V4Z" />
      ) : level === 'high' ? (
        <path d="M3 9v6h4l5 5V4L7 9H3Zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.47 4.47 0 0 0 2.5-4ZM14 3.23v2.06a7 7 0 0 1 0 13.42v2.06a9 9 0 0 0 0-17.54Z" />
      ) : (
        // media-chrome uses the same icon for low and medium.
        <path d="M3 9v6h4l5 5V4L7 9H3Zm13.5 3A4.5 4.5 0 0 0 14 8v8a4.47 4.47 0 0 0 2.5-4Z" />
      )}
    </Icon>
  );
}

export function PipIcon(props: IconProps) {
  return (
    <Icon viewBox="0 0 28 24" {...props}>
      <path d="M24 3H4a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h20a1 1 0 0 0 1-1V4a1 1 0 0 0-1-1Zm-1 16H5V5h18v14Zm-3-8h-7v5h7v-5Z" />
    </Icon>
  );
}

export function FullscreenIcon({
  fullscreen,
  ...props
}: IconProps & { fullscreen: boolean }) {
  return (
    <Icon viewBox="0 0 26 24" {...props}>
      {fullscreen ? (
        <path d="M18.5 6.5V3H16v6h6V6.5h-3.5ZM16 21h2.5v-3.5H22V15h-6v6ZM4 17.5h3.5V21H10v-6H4v2.5Zm3.5-11H4V9h6V3H7.5v3.5Z" />
      ) : (
        <path d="M16 3v2.5h3.5V9H22V3h-6ZM4 9h2.5V5.5H10V3H4v6Zm15.5 9.5H16V21h6v-6h-2.5v3.5ZM6.5 15H4v6h6v-2.5H6.5V15Z" />
      )}
    </Icon>
  );
}

const SEEK_TEXT_STYLE = {
  fontSize: 8,
  fontFamily: 'Arial-BoldMT, Arial',
  fontWeight: 700,
} as const;

export function SeekIcon({
  direction,
  seconds,
  ...props
}: IconProps & { direction: 'forward' | 'backward'; seconds: number }) {
  return (
    <Icon viewBox="0 0 20 24" {...props}>
      <text
        style={SEEK_TEXT_STYLE}
        transform={
          direction === 'backward'
            ? 'translate(2.18 19.87)'
            : 'translate(8.9 19.87)'
        }
      >
        {seconds}
      </text>
      <path
        d={
          direction === 'backward'
            ? 'M10 6V3L4.37 7 10 10.94V8a5.54 5.54 0 0 1 1.9 10.48v2.12A7.5 7.5 0 0 0 10 6Z'
            : 'M10 6V3l5.61 4L10 10.94V8a5.54 5.54 0 0 0-1.9 10.48v2.12A7.5 7.5 0 0 1 10 6Z'
        }
      />
    </Icon>
  );
}
