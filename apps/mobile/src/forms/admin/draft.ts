import {
  buttonConfigSchema,
  createPropertyInput,
  emptyButtonConfig,
  mergeButtonForm,
  preservingButtonUpdateInput,
  updatePropertyInput,
  type ButtonConfig,
  type DatabaseProperty,
  type FormField,
} from "../../reuse/database";
import type { Translate } from "../../sidebar/model";

export const formFieldLimit = 30;

export function readButton(property: DatabaseProperty): ButtonConfig | undefined {
  const button = property.config.button;
  return buttonConfigSchema.safeParse(button === undefined ? {} : button).data;
}

export function splitOptions(text: string): string[] {
  return text
    .split(",")
    .map((option) => option.trim())
    .filter(Boolean);
}

export function moveFormField<T extends FormField>(fields: readonly T[], index: number, step: -1 | 1): T[] {
  const next = [...fields];
  const target = index + step;
  if (index >= 0 && index < next.length && target >= 0 && target < next.length) {
    [next[index], next[target]] = [next[target]!, next[index]!];
  }
  return next;
}

export type FormDraft = NonNullable<ButtonConfig["form"]>;
export type FormEdit =
  { kind: "create"; id: string; name: string; form: FormDraft } | { kind: "update"; id: string; form: FormDraft; expected: DatabaseProperty };

export class FormError extends Error {
  constructor(
    readonly key: Parameters<Translate>[0],
    readonly args?: Parameters<Translate>[1],
  ) {
    super(key);
  }
  messageFor(t: Translate) {
    return t(this.key, this.args);
  }
}

function checkedConfig(result: ReturnType<typeof updatePropertyInput.safeParse>) {
  if (!result.success) {
    const first = result.error.issues[0];
    const field = first?.path.join(".");
    if (field) throw new FormError("error.invalidField", { field, message: first.message });
    throw new FormError("error.invalidInput");
  }
  if (!result.data.config?.button) throw new FormError("error.invalidInput");
  // A button has no options.
  const { options: _, button, ...config } = result.data.config;
  return { name: result.data.name, config: { ...config, button } };
}

export function changeButtonForm(current: DatabaseProperty, form: FormDraft | null) {
  if (!readButton(current)) throw new FormError("mobileForm.newerButton");
  const config = mergeButtonForm(current.config, form);
  const known = updatePropertyInput.safeParse({ config });
  const result = known.success ? known : preservingButtonUpdateInput.safeParse({ config });
  return mergeButtonForm(current.config, checkedConfig(result).config.button.form);
}

export function formPayload(edit: FormEdit, current?: DatabaseProperty) {
  const form = edit.form.fields.length ? edit.form : null;
  if (edit.kind === "update") return { name: undefined, config: changeButtonForm(current ?? edit.expected, form) };
  if (!form) throw new FormError("mobileForm.addFieldFirst");
  const result = checkedConfig(
    createPropertyInput.safeParse({
      name: edit.name,
      type: "button",
      config: { button: { ...emptyButtonConfig(), form } },
    }),
  );
  return { name: result.name, config: result.config };
}
