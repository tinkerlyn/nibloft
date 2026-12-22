import { useState } from "react";
import { Button, Modal, Text, View } from "react-native";
import { colors, space, typography } from "../../design/tokens";
import type { AccountRecovery } from "./flow";
import type { recoveryMessages } from "./messages";

/**
 * What the person can do with locked work once the server confirmed that its whole account was permanently deleted:
 * keep it locked, which is also what closing the sheet does, or erase the account's data from this iPad after a
 * separate confirmation. Mount it with the account as its key, so a confirmation never carries over to another one.
 */
export function LockedWork({
  account,
  importNotice,
  copy,
  scheme,
  busy,
  failed,
  incomplete,
  run,
  onExport,
}: {
  account: string;
  importNotice?: string;
  copy: (typeof recoveryMessages)["en"];
  scheme: "dark" | "light";
  busy: boolean;
  failed: boolean;
  /** The last export lacks work that is locked or can't be read. */
  incomplete: boolean;
  run: (action: (flow: AccountRecovery) => Promise<unknown>) => void;
  /** Absent when all that is left is locked: an export would have nothing in it. */
  onExport?: () => void;
}) {
  const [erasing, setErasing] = useState(false);
  const keep = () =>
    run(async (flow) => {
      if (erasing) await flow.cancelErase();
      else await flow.decideLater();
      setErasing(false);
    });
  // Unmounts this sheet once the data is gone. Refused at the last check, it goes back to the choice.
  const erase = () =>
    run(async (flow) => {
      if (!(await flow.eraseLocked())) setErasing(false);
    });
  const secondary = { color: colors.labelSecondary[scheme] };
  return (
    <Modal visible animationType="slide" presentationStyle="formSheet" onRequestClose={keep}>
      <View style={{ flex: 1, backgroundColor: colors.background[scheme], padding: space[6], gap: space[4] }}>
        <Text
          accessibilityRole="header"
          style={{ color: colors.labelPrimary[scheme], fontSize: typography.heading2.size, fontWeight: typography.heading2.weight }}
        >
          {erasing ? copy.eraseTitle : copy.lockedTitle}
        </Text>
        <Text style={{ ...secondary, fontSize: typography.contentBody.size }}>{erasing ? copy.eraseWarning : copy.lockedBody}</Text>
        <Text style={secondary}>{account}</Text>
        {!erasing && !onExport && <Text style={secondary}>{copy.nothingToExport}</Text>}
        {!!importNotice && <Text style={secondary}>{importNotice}</Text>}
        {incomplete && !erasing && (
          <Text accessibilityRole="alert" style={{ color: colors.labelPrimary[scheme] }}>
            {copy.exportIncomplete}
          </Text>
        )}
        {failed && (
          <Text accessibilityRole="alert" style={{ color: colors.labelPrimary[scheme] }}>
            {copy.failed}
          </Text>
        )}
        <Button title={copy.keepLocked} disabled={busy} onPress={keep} />
        {erasing ? (
          <Button title={copy.eraseConfirm} color="#b42318" disabled={busy} onPress={erase} />
        ) : (
          <>
            {onExport && <Button title={copy.exportOther} disabled={busy} onPress={onExport} />}
            <Button title={copy.erase} color="#b42318" disabled={busy} onPress={() => run(async (flow) => setErasing(await flow.reviewErase()))} />
          </>
        )}
      </View>
    </Modal>
  );
}
