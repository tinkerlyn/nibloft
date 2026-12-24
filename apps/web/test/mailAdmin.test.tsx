import { LOCALES, setLocaleResolver, t, type MailSettings } from "@nibloft/shared";
import { afterEach, expect, it, vi } from "vitest";
import { MailFields, toForm, toInput, type MailForm } from "../src/pages/MailAdmin";
import { change, expand, field, text } from "./machineKeysTree";

vi.mock("../src/lib/branding", () => ({ BrandLogo: () => null, useBranding: () => ({ name: "Nibloft" }) }));

const saved: MailSettings = {
  provider: "smtp",
  from: "nibloft@example.test",
  smtp: { host: "smtp.example.test", port: 587, security: "starttls", user: "nibloft" },
  hasSecret: true,
};

/** The form as the page holds it, operated through its inputs. */
function mount(settings: MailSettings | null = saved) {
  let form = toForm(settings);
  const ui = () => expand(<MailFields form={form} saved={settings} set={(patch: Partial<MailForm>) => (form = { ...form, ...patch })} />);
  return {
    form: () => form,
    type: (label: string, value: string) => change(field(ui(), label), value),
    /** What the password input says about the saved one. */
    password: () => {
      const { placeholder, required } = field(ui(), t("mail.password")).props;
      return { keeps: placeholder === t("backup.passwordKept"), required: !!required, asks: text(ui()).includes(t("mail.passwordAgain")) };
    },
  };
}

const KEPT = { keeps: true, required: false, asks: false };
const ASKED = { keeps: false, required: true, asks: true };
const NEITHER = { keeps: false, required: false, asks: false };

afterEach(() => setLocaleResolver(() => "en"));

it("offers the saved password for a new sender only, and leaves it out of the request", () => {
  const m = mount();
  expect(m.password()).toEqual(KEPT);
  m.type(t("mail.from"), "New sender <new@example.test>");
  m.type(t("mail.host"), " smtp.example.test ");
  expect(m.password()).toEqual(KEPT);
  expect(toInput(m.form())).toEqual({ provider: "smtp", from: "New sender <new@example.test>", smtp: saved.smtp });
});

it.each([
  ["mail.host", "other.example.test", "smtp.example.test"],
  ["mail.port", "2525", "587"],
  ["mail.security", "tls", "starttls"],
  ["mail.user", "someone-else", "nibloft"],
] as const)("asks for the password again when %s changes, until it is typed or the change undone", (label, value, original) => {
  const m = mount();
  m.type(t(label), value);
  expect(m.password()).toEqual(ASKED);
  m.type(t(label), original);
  expect(m.password()).toEqual(KEPT);
  m.type(t(label), value);
  m.type(t("mail.password"), "synthetic");
  expect(m.password()).toEqual(NEITHER);
  expect(toInput(m.form()).smtp?.password).toBe("synthetic");
});

it("says nothing about a saved password without sign-in, without a saved one, or after Resend", () => {
  const relay = mount();
  relay.type(t("mail.user"), "");
  relay.type(t("mail.host"), "relay.example.test");
  expect(relay.password()).toEqual(NEITHER);
  expect(mount(null).password()).toEqual(NEITHER);
  expect(mount({ ...saved, hasSecret: false }).password()).toEqual(NEITHER);

  const resend: MailSettings = { provider: "resend", from: saved.from, smtp: null, hasSecret: true };
  const key = (settings: MailSettings) =>
    field(expand(<MailFields form={{ ...toForm(settings), provider: "resend" }} saved={settings} set={() => {}} />), t("mail.resendKey")).props;
  expect(key(resend)).toMatchObject({ placeholder: t("backup.passwordKept"), required: false });
  expect(key(saved)).toMatchObject({ placeholder: "re_…", required: true });
});

it("asks in every language", () => {
  const texts = LOCALES.map((locale) => {
    setLocaleResolver(() => locale);
    const moved = { ...toForm(saved), host: "other.example.test" };
    const ui = text(expand(<MailFields form={moved} saved={saved} set={() => {}} />));
    expect(ui).toContain(t("mail.passwordAgain"));
    return t("mail.passwordAgain");
  });
  expect(new Set(texts).size).toBe(LOCALES.length);
});
