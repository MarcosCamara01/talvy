import {
  cardDescriptorSchema,
  type CardDescriptor,
} from "@talvy/core/client";
import { TalvyCard } from "@talvy/react";
import type { UIMessage } from "ai";
import type { ReactElement } from "react";

export interface TalvyMessageCardsProps {
  readonly message: UIMessage;
  readonly className?: string;
  readonly onCardChange?: (index: number, next: CardDescriptor) => void;
}

function isPlainRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractToolOutputFromPart(part: unknown): unknown {
  if (!isPlainRecord(part)) {
    return undefined;
  }

  const partType = part["type"];
  if (typeof partType !== "string") {
    return undefined;
  }

  if (
    partType === "dynamic-tool" ||
    (partType.startsWith("tool-") && partType !== "tool-invocation")
  ) {
    return part["state"] === "output-available" ? part["output"] : undefined;
  }

  if (partType === "tool-invocation") {
    const nested = part["toolInvocation"];
    const source = isPlainRecord(nested) ? nested : part;
    if (
      source["state"] === "result" ||
      (source["state"] === undefined && Object.hasOwn(source, "result"))
    ) {
      return source["result"];
    }
    if (source["state"] === "output-available") {
      return source["output"];
    }
  }

  return undefined;
}

function parseCardFromOutput(output: unknown): CardDescriptor | null {
  if (!isPlainRecord(output) || output["isError"] === true) {
    return null;
  }

  if (output["_talvyCard"] !== undefined) {
    const parsed = cardDescriptorSchema.safeParse(output["_talvyCard"]);
    if (parsed.success) {
      return parsed.data;
    }
  }

  if (output["card"] !== undefined) {
    const parsed = cardDescriptorSchema.safeParse(output["card"]);
    if (parsed.success) {
      return parsed.data;
    }
  }

  return null;
}

export type UIMessageLike = UIMessage | { readonly parts: readonly unknown[] };

interface CardPart {
  readonly partIndex: number;
  readonly card: CardDescriptor;
}

function findCardParts(message: UIMessageLike): readonly CardPart[] {
  if ("role" in message && message.role !== "assistant") return [];
  return message.parts.flatMap((part, partIndex) => {
    const card = parseCardFromOutput(extractToolOutputFromPart(part));
    return card === null ? [] : [{ partIndex, card }];
  });
}

export function extractTalvyCards(
  message: UIMessageLike,
): readonly CardDescriptor[] {
  return findCardParts(message).map(({ card }) => card);
}

export function TalvyMessageCards({
  message,
  className,
  onCardChange,
}: TalvyMessageCardsProps): ReactElement | null {
  const cardParts = findCardParts(message);
  if (cardParts.length === 0) {
    return null;
  }

  return (
    <div
      {...(className !== undefined ? { className } : {})}
      data-talvy-message-cards={message.id}
    >
      {cardParts.map(({ partIndex, card }, index) => (
        <TalvyCard
          // Not the card's own position, which changes when a tool that was called earlier finishes later.
          key={`${message.id}-${partIndex}`}
          card={card}
          {...(onCardChange !== undefined
            ? {
                onCardChange: (next: CardDescriptor) => {
                  onCardChange(index, next);
                },
              }
            : {})}
        />
      ))}
    </div>
  );
}
