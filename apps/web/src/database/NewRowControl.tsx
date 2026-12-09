import { cloneElement, type MouseEvent, type ReactElement } from "react";
import type { NewRowValues } from "@nibloft/shared";
import { CreationSplit, useTypedCreation } from "../components/TypedCreation";

/** The button a view shows to add a row: New row takes over its click when the view asks for another type. */
export type RowButton = ReactElement<{ onClick?: (e: MouseEvent<HTMLElement>) => void }>;

export function NewRowControl({
  databaseId,
  prefill,
  primary,
  className,
  toggleClassName,
  onCreated,
}: {
  databaseId: string;
  prefill: () => NewRowValues;
  primary: RowButton;
  className?: string;
  toggleClassName?: string;
  onCreated?: (id: string) => void;
}) {
  const { types, choose, dialog } = useTypedCreation();
  const create = (type: (typeof types)[number]) => void choose(type, { databaseId, prefill: prefill() }, onCreated);
  // In a view filtered on Files, the main button asks for the PDF: a Document row would leave the view at once.
  const button = cloneElement(primary, {
    onClick: (e: MouseEvent<HTMLElement>) => {
      if (prefill().pageType === "file" && types.includes("file")) create("file");
      else primary.props.onClick?.(e);
    },
  });
  return (
    <>
      <CreationSplit
        types={types}
        primary={button}
        className={className}
        toggleClassName={toggleClassName}
        onChoice={(type) => {
          if (type !== "document") create(type);
        }}
      />
      {dialog}
    </>
  );
}
