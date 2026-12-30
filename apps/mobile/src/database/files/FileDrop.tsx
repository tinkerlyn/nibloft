import { requireNativeView } from "expo";
import type { ViewProps } from "react-native";
import type { DroppedFile } from "../../../modules/connection-keychain";

/** Takes files that are dragged here from another app. `failed`: how many of them could not be read. */
export const FileDropView = requireNativeView<
  ViewProps & { enabled: boolean; onFiles(event: { nativeEvent: { files: DroppedFile[]; failed: number } }): void }
>("ConnectionKeychain", "FileDropView");
