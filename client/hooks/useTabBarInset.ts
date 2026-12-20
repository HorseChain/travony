import { createContext, useContext } from "react";
import { BottomTabBarHeightContext } from "@react-navigation/bottom-tabs";
import { useSafeAreaInsets } from "react-native-safe-area-context";

/**
 * True inside the rider app's chat shell, where the only bottom bar is a slim
 * in-flow "Back to chat" strip (it takes its own space, so content is never
 * covered and needs no extra padding).
 */
export const InFlowTabBarContext = createContext(false);

/**
 * Bottom inset that clears the floating (absolute-positioned) tab bar when the
 * screen lives inside the tab navigator, and falls back to the safe-area inset
 * everywhere else. Use this for scroll-content bottom padding so buttons never
 * hide behind the tab bar.
 */
export function useTabBarInset(): number {
  const tabBarHeight = useContext(BottomTabBarHeightContext) ?? 0;
  const inFlow = useContext(InFlowTabBarContext);
  const insets = useSafeAreaInsets();
  if (inFlow) return Math.max(insets.bottom, 16);
  return Math.max(tabBarHeight, insets.bottom);
}
