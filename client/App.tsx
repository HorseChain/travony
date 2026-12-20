import React, { useEffect, useCallback, useState } from "react";
import { StyleSheet, View } from "react-native";
import { NavigationContainer, DefaultTheme, DarkTheme, LinkingOptions } from "@react-navigation/native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import * as SplashScreen from "expo-splash-screen";
import { useFonts } from "expo-font";
import Ionicons from "@expo/vector-icons/Ionicons";
import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "@/lib/query-client";

import RootStackNavigator from "@/navigation/RootStackNavigator";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { reportCrash } from "@/lib/reportCrash";
import { LiteModeProvider } from "@/hooks/useLiteMode";
import { NetworkStatusBanner } from "@/components/NetworkStatusBanner";
import { useTheme } from "@/hooks/useTheme";
import { AuthGateProvider } from "@/hooks/useAuthGate";
import { LoginSheet } from "@/components/auth/LoginSheet";
import { useAutoShareRiderLocation } from "@/hooks/useAutoShareRiderLocation";

let KeyboardProvider: React.ComponentType<{ children: React.ReactNode }> | null = null;
try {
  KeyboardProvider = require("react-native-keyboard-controller").KeyboardProvider;
} catch (e) {
  KeyboardProvider = null;
}

SplashScreen.preventAutoHideAsync();

// Deep-link config: travony-rider://book?driverId=<id> → MapHome booking screen.
// The navigator hierarchy: RootStack → Main (tabs) → HomeTab (stack) → MapHome.
const linking: LinkingOptions<any> = {
  prefixes: ["travony-rider://"],
  config: {
    screens: {
      Main: {
        screens: {
          HomeTab: {
            screens: {
              MapHome: {
                path: "book",
                parse: { driverId: (id: string) => id },
              },
            },
          },
        },
      },
    },
  },
};

function ThemedNavigation() {
  const { theme, isDark } = useTheme();
  const base = isDark ? DarkTheme : DefaultTheme;
  const navTheme = {
    ...base,
    colors: {
      ...base.colors,
      primary: theme.primary,
      background: theme.backgroundRoot,
      card: theme.backgroundRoot,
      text: theme.text,
      border: theme.border,
    },
  };

  return (
    <NavigationContainer theme={navTheme} linking={linking}>
      <RootStackNavigator />
    </NavigationContainer>
  );
}

// Mounted once, app-wide: the instant a rider's ride is requested — by voice
// through the assistant, typed, or booked by hand — their live GPS starts
// reaching the driver automatically, no matter which screen is on top. A
// no-op for the driver app (gated on role === "customer" inside the hook).
function AutoShareRiderLocation() {
  useAutoShareRiderLocation();
  return null;
}

function SafeKeyboardProvider({ children }: { children: React.ReactNode }) {
  if (KeyboardProvider) {
    try {
      return <KeyboardProvider>{children}</KeyboardProvider>;
    } catch (e) {
      return <>{children}</>;
    }
  }
  return <>{children}</>;
}

export default function App() {
  const [fontsLoaded, fontError] = useFonts({
    ...Ionicons.font,
    ...MaterialIcons.font,
  });
  const [fontLoadTimedOut, setFontLoadTimedOut] = useState(false);

  // A stalled native font asset download must not keep both app variants on
  // the branded splash screen forever. The app can use system fallbacks until
  // the icon fonts finish loading.
  useEffect(() => {
    if (fontsLoaded || fontError) return;
    const timer = setTimeout(() => {
      console.warn("Icon fonts did not load in time; starting with system fallbacks.");
      setFontLoadTimedOut(true);
    }, 8000);
    return () => clearTimeout(timer);
  }, [fontsLoaded, fontError]);

  const onLayoutRootView = useCallback(async () => {
    if (fontsLoaded || fontError || fontLoadTimedOut) {
      await SplashScreen.hideAsync();
    }
  }, [fontsLoaded, fontError, fontLoadTimedOut]);

  useEffect(() => {
    if (fontError) {
      console.warn("Font loading error:", fontError);
    }
  }, [fontError]);

  if (!fontsLoaded && !fontError && !fontLoadTimedOut) {
    return null;
  }

  return (
    <ErrorBoundary onError={reportCrash}>
      <QueryClientProvider client={queryClient}>
        <LiteModeProvider>
          <SafeAreaProvider>
            <GestureHandlerRootView style={styles.root} onLayout={onLayoutRootView}>
              <SafeKeyboardProvider>
                <AuthGateProvider>
                  <ThemedNavigation />
                  <LoginSheet />
                  <NetworkStatusBanner />
                  <AutoShareRiderLocation />
                  <StatusBar style="auto" />
                </AuthGateProvider>
              </SafeKeyboardProvider>
            </GestureHandlerRootView>
          </SafeAreaProvider>
        </LiteModeProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
});
