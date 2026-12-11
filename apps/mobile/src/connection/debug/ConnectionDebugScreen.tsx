import { DiscussionScreen } from "../../discussion/DiscussionScreen";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { tIn } from "../../reuse/i18n";
import { TimerTrial } from "../../plugins/timer/core/TimerPanel";
import { SyncDebugPanel } from "../../sync/DebugPanel";
import { useNavigation } from "@react-navigation/native";
import { useState } from "react";
import { Alert, Button, ScrollView, Text, TextInput, useColorScheme, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { colors, hitTarget, radius, space, typography } from "../../design/tokens";
import {
  accountKey,
  ConnectionError,
  connectServer,
  forgetServer,
  HOSTED_ISSUER,
  profileKey,
  recoverConnectionCatalog,
  retryConnectionInitialization,
  useConnectionSnapshot,
  type AccountIdentity,
  type ConnectionState,
} from "..";

const labels: Record<ConnectionState, string> = {
  signed_out: "Signed out",
  connecting: "Connecting",
  online: "Online",
  offline: "Offline",
  needs_sign_in: "Needs sign-in",
  upgrade_required: "Update the app",
  server_identity_changed: "Server identity changed",
};

export function ConnectionDebugScreen() {
  const navigation = useNavigation();
  const { locale } = useAccountPresentation();
  const [discussion, setDiscussion] = useState<AccountIdentity>();
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  const { profiles, accounts, ready, startupError } = useConnectionSnapshot();
  const [address, setAddress] = useState(HOSTED_ISSUER);
  const [probing, setProbing] = useState(false);
  const [failure, setFailure] = useState<ConnectionError>();
  const text = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };

  async function probe(target = address, acceptReplacement?: string) {
    setProbing(true);
    setFailure(undefined);
    try {
      const profile = await connectServer(target, { acceptReplacement });
      setAddress(profile.issuer);
    } catch (error) {
      setFailure(error instanceof ConnectionError ? error : new ConnectionError("storage"));
    } finally {
      setProbing(false);
    }
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.background[scheme] }}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: space[6], gap: space[4] }}>
        <View style={{ alignSelf: "flex-start" }}>
          <Button title="Back" onPress={() => navigation.goBack()} />
        </View>
        <Text accessibilityRole="header" style={{ ...text, fontSize: typography.heading2.size, fontWeight: typography.heading2.weight }}>
          Connections
        </Text>
        <TimerTrial />
        <TextInput
          accessibilityLabel="Server address"
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          value={address}
          onChangeText={(value) => {
            setAddress(value);
            setFailure(undefined);
          }}
          style={{
            ...text,
            paddingHorizontal: space[3],
            fontSize: typography.contentBody.size,
            minHeight: hitTarget.min,
            borderRadius: radius.control,
            borderWidth: 1,
            borderColor: colors.separatorStrong[scheme],
          }}
        />
        <View style={{ alignSelf: "flex-start" }}>
          <Button title={probing ? "Connecting…" : "Connect"} disabled={probing} onPress={() => void probe()} />
        </View>
        {failure && (
          <Text accessibilityRole="alert" style={text}>
            {failure.message}
          </Text>
        )}
        {failure?.details.target && (
          <View style={{ alignSelf: "flex-start" }}>
            <Button
              title={`Connect to ${failure.details.target}`}
              onPress={() => void probe(failure.details.target, failure.details.instanceId)}
              disabled={probing}
            />
          </View>
        )}
        {startupError && (
          <View>
            <Text accessibilityRole="alert" style={text}>
              {new ConnectionError(startupError).message}
            </Text>
            <Button title="Retry" onPress={() => void retryConnectionInitialization().catch(() => undefined)} />
            {startupError === "catalog_corrupt" && (
              <Button
                title="Recover saved connections"
                onPress={() =>
                  Alert.alert(
                    "Recover saved connections?",
                    "The backup may be older than your latest connections. Replica data and credentials stay on this iPad.",
                    [
                      { text: "Cancel", style: "cancel" },
                      {
                        text: "Recover",
                        onPress: () =>
                          void recoverConnectionCatalog().catch((error: unknown) =>
                            setFailure(error instanceof ConnectionError ? error : new ConnectionError("storage")),
                          ),
                      },
                    ],
                  )
                }
              />
            )}
          </View>
        )}
        {!ready && !startupError && <Text style={secondary}>Loading saved connections…</Text>}
        {profiles.map(({ profile, state, sharedInstanceId }) => (
          <View key={profileKey(profile)} style={{ gap: space[1], paddingVertical: space[2] }}>
            <Text style={text}>
              {profile.descriptor.branding.name} · {labels[state]}
            </Text>
            <Text style={secondary}>{profile.issuer}</Text>
            {sharedInstanceId && <Text style={secondary}>Another server address reports this installation ID.</Text>}
            {!accounts.some(({ identity }) => profileKey(identity) === profileKey(profile)) && (
              <View style={{ alignSelf: "flex-start" }}>
                <Button
                  title="Forget server"
                  onPress={() =>
                    void forgetServer(profile).catch((error: unknown) => setFailure(error instanceof ConnectionError ? error : new ConnectionError("storage")))
                  }
                />
              </View>
            )}
            {accounts
              .filter(({ identity }) => profileKey(identity) === profileKey(profile))
              .map(({ identity, state }) => (
                <View key={accountKey(identity)}>
                  <Text style={secondary}>
                    {identity.userId} · {labels[state]}
                  </Text>
                  {(state === "online" || state === "offline" || state === "connecting") && (
                    <>
                      <Button title={tIn(locale, "comments.title")} onPress={() => setDiscussion(identity)} />
                      <SyncDebugPanel identity={identity} />
                    </>
                  )}
                </View>
              ))}
          </View>
        ))}
      </ScrollView>
      {discussion && <DiscussionScreen account={discussion} onClose={() => setDiscussion(undefined)} />}
    </SafeAreaView>
  );
}
