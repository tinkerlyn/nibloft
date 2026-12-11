import { buttonConfigSchema, type ButtonConfig, type FormField } from "./buttons.js";
import { updatePropertyInput, type PropertyConfig } from "./databases.js";

export type ButtonForm = NonNullable<ButtonConfig["form"]>;

/** Keep the stored JSON outside the known form fields, including fields this client cannot display. */
export function mergeButtonForm(config: PropertyConfig, form: ButtonForm | null): PropertyConfig & { button: ButtonConfig } {
  const button = config.button;
  const previous = button?.form;
  const byId = new Map<string, FormField[]>();
  for (const field of previous?.fields ?? []) {
    const matches = byId.get(field.id) ?? [];
    matches.push(field);
    byId.set(field.id, matches);
  }
  return {
    ...config,
    button: {
      ...(button ?? buttonConfigSchema.parse({})),
      form: form && {
        ...previous,
        title: form.title,
        fields: form.fields.map((field) => {
          const stored = byId.get(field.id)?.shift();
          const { id, label, type, required, options } = field;
          const merged = { ...stored, id, label, type, required };
          if (options === undefined) delete merged.options;
          else merged.options = options;
          return merged;
        }),
      },
    },
  };
}

/** Validate the browser's known settings without stripping forward-compatible JSON. */
export const preservingButtonUpdateInput = updatePropertyInput.extend({
  config: updatePropertyInput.shape.config.unwrap().strip(),
});
