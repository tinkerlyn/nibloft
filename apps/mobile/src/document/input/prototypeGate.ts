import Constants from "expo-constants";
import { documentInputModule } from "../../../modules/document-input";

/**
 * Debug builds, and Release builds made with NIBLOFT_IOS_DOCUMENT_INPUT_PROTOTYPE=true to measure input on an iPad.
 * The switch is off by default, and app.config.ts refuses it for the App Store bundle identifier.
 */
export const documentInputPrototypeEnabled = () => __DEV__ || Constants.expoConfig?.extra?.documentInputPrototype === true;

export const documentInputCheckRequested = () => documentInputPrototypeEnabled() && documentInputModule.checkRequested();
