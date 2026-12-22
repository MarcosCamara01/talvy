import type { ComponentProps, ReactElement } from "react";

type Name = "maze-start" | "maze-finished" | "gate-closed" | "gate-open";

interface StillProps extends Omit<ComponentProps<"img">, "src" | "alt"> {
  readonly name: Name;
  readonly alt: string;
  /** The picture for visitors who prefer less motion, chosen before any script runs. */
  readonly settled?: Name;
  /** There is another cut of it for the one-column layout. */
  readonly narrow?: boolean;
}

const BOTH = [true, false] as const;

/** A pre-rendered board in the visitor's colour scheme. */
export function Still({ name, settled = name, narrow = false, alt, ...img }: StillProps): ReactElement {
  const cuts = BOTH.flatMap((still) =>
    BOTH.flatMap((small) =>
      BOTH.map((dark) => ({
        src: `/board/${dark ? "dark" : "light"}/${still ? settled : name}${small ? "-narrow" : ""}.webp`,
        media: [still && "(prefers-reduced-motion: reduce)", small && "(max-width: 860px)", dark && "(prefers-color-scheme: dark)"].filter(Boolean).join(" and "),
        used: (!still || settled !== name) && (!small || narrow),
      })),
    ),
  ).filter((cut) => cut.used && cut.media);
  return (
    <picture>
      {cuts.map(({ src, media }) => (
        <source key={media} media={media} srcSet={src} />
      ))}
      <img src={`/board/light/${name}.webp`} alt={alt} {...img} />
    </picture>
  );
}
