import React from "react";
import { createBottomTabNavigator, type BottomTabBarProps } from "@react-navigation/bottom-tabs";
import Ionicons from "@expo/vector-icons/Ionicons";
import { Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import HomeStackNavigator from "@/navigation/HomeStackNavigator";
import BookingsStackNavigator from "@/navigation/BookingsStackNavigator";
import WalletStackNavigator from "@/navigation/WalletStackNavigator";
import SocialStackNavigator from "@/navigation/SocialStackNavigator";
import ProfileStackNavigator from "@/navigation/ProfileStackNavigator";
import { ThemedText } from "@/components/ThemedText";
import { useTheme } from "@/hooks/useTheme";
import { BorderRadius, Spacing, Typography } from "@/constants/theme";
import { useAuth } from "@/hooks/useAuth";
import { useAuthGate } from "@/hooks/useAuthGate";
import { useNotificationAlerts } from "@/hooks/useNotifications";
import { InFlowTabBarContext } from "@/hooks/useTabBarInset";

export type MainTabParamList = {
  HomeTab: undefined;
  BookingsTab: undefined;
  WalletTab: undefined;
  SocialTab: undefined;
  ProfileTab: undefined;
};

const Tab = createBottomTabNavigator<MainTabParamList>();

/**
 * The rider app is one conversation. The old tab bar is gone: every other
 * area (trips, wallet, live, profile…) opens from the chat's side menu, and
 * the tab navigator is only the router behind it. On those areas' top-level
 * screens a slim strip offers the way back to the chat. Deeper screens keep
 * their own back arrow, and the chat itself shows nothing at the bottom.
 */
function ChatReturnBar({ state, navigation }: BottomTabBarProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const route = state.routes[state.index];
  if (route.name === "HomeTab") return null;
  const nestedIndex = (route.state as { index?: number } | undefined)?.index ?? 0;
  if (nestedIndex > 0) return null;

  return (
    <View
      style={[
        styles.bar,
        {
          backgroundColor: theme.backgroundRoot,
          borderTopColor: theme.border,
          paddingBottom: Math.max(insets.bottom, Spacing.sm),
        },
      ]}
    >
      <Pressable
        onPress={() => navigation.navigate("HomeTab")}
        accessibilityRole="button"
        accessibilityLabel="Back to chat"
        style={({ pressed }) => [
          styles.pill,
          { backgroundColor: theme.primary + "18", opacity: pressed ? 0.8 : 1 },
        ]}
      >
        <Ionicons name="chatbubble-ellipses-outline" size={18} color={theme.primary} />
        <ThemedText style={[styles.pillText, { color: theme.primary }]}>Back to chat</ThemedText>
      </Pressable>
    </View>
  );
}

export default function MainTabNavigator() {
  const { isAuthenticated } = useAuth();
  const { openLoginSheet } = useAuthGate();

  useNotificationAlerts();

  return (
    <InFlowTabBarContext.Provider value={true}>
      <Tab.Navigator
        initialRouteName="HomeTab"
        tabBar={(props) => <ChatReturnBar {...props} />}
        screenListeners={({ route }) => ({
          tabPress: (e) => {
            if (!isAuthenticated && route.name !== "HomeTab") {
              e.preventDefault();
              openLoginSheet();
            }
          },
        })}
        screenOptions={{ headerShown: false }}
      >
        <Tab.Screen name="HomeTab" component={HomeStackNavigator} options={{ title: "Chat" }} />
        <Tab.Screen name="BookingsTab" component={BookingsStackNavigator} options={{ title: "My trips" }} />
        <Tab.Screen name="WalletTab" component={WalletStackNavigator} options={{ title: "Wallet" }} />
        <Tab.Screen name="SocialTab" component={SocialStackNavigator} options={{ title: "Live & Network" }} />
        <Tab.Screen name="ProfileTab" component={ProfileStackNavigator} options={{ title: "Profile" }} />
      </Tab.Navigator>
    </InFlowTabBarContext.Provider>
  );
}

const styles = StyleSheet.create({
  bar: {
    alignItems: "center",
    justifyContent: "center",
    paddingTop: Spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 40,
    paddingHorizontal: Spacing.lg,
    borderRadius: BorderRadius.full,
  },
  pillText: {
    ...Typography.labelBold,
  },
});
