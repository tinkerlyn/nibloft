import { useImperativeHandle, useLayoutEffect, useRef, type ComponentRef, type Ref } from "react";
import { ActionSheetIOS, findNodeHandle, useWindowDimensions, type ScrollView } from "react-native";
import { breakpoints } from "../design/tokens";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { NavigationGuard } from "../notifications/navigation";

/** The native sheet, its editors, the switcher and notification navigation share one pending decision. */
export function useSpaceTransition(dirty: boolean, beginDecision: () => ((discard: boolean) => void) | undefined, transitionRef?: Ref<NavigationGuard>) {
  const { t, scheme } = useAccountPresentation();
  const { width } = useWindowDimensions();
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const pending = useRef<((discard: boolean) => void) | null>(null);
  useLayoutEffect(
    () => () => {
      pending.current?.(false);
      pending.current = null;
    },
    [],
  );

  const transition: NavigationGuard = (proceed) => {
    if (pending.current) return;
    if (!dirty) return proceed();
    const finish = beginDecision();
    if (!finish) return;
    pending.current = finish;
    // A regular-width iPad popover hides the UIKit cancel action. Keep Editing must
    // remain visible, while a tap outside the popover also releases the decision.
    const options = [t("mobileSpaces.discardChanges"), t("mobileSpaces.keepEditing")];
    if (width >= breakpoints.medium) options.push(t("common.cancel"));
    ActionSheetIOS.showActionSheetWithOptions(
      {
        anchor: findNodeHandle(scrollRef.current) ?? undefined,
        userInterfaceStyle: scheme,
        options,
        destructiveButtonIndex: 0,
        cancelButtonIndex: options.length - 1,
      },
      (index) => {
        if (pending.current !== finish) return;
        pending.current = null;
        finish(index === 0);
        if (index === 0) proceed();
      },
    );
  };
  useImperativeHandle(transitionRef, () => transition);
  return { transition, scrollRef };
}
