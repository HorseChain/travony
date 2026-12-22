/**
 * Tap to Verify inside T Ride and T Driver. The screen itself is the same page as on
 * noderoad.net (/tap-verify-app, see web/tap-verify); the app adds the location
 * permission, keeps the screen on, and handles sharing and leaving.
 */
import React, { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Linking, Platform, Pressable, Share, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { useKeepAwake } from "expo-keep-awake";
import * as Location from "expo-location";
import { useNavigation, usePreventRemove } from "@react-navigation/native";

import { ThemedText } from "@/components/ThemedText";
import { Colors, Spacing, Typography } from "@/constants/theme";
import { useTabBarInset } from "@/hooks/useTabBarInset";
import { getApiUrl, getAuthToken } from "@/lib/query-client";

const BG = "#070B10";

export default function TapVerifyScreen() {
  useKeepAwake();
  const insets = useSafeAreaInsets();
  const bottom = useTabBarInset();
  const navigation = useNavigation();
  const web = useRef<WebView>(null);
  // undefined until the location question is answered and the sign-in is read.
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [active, setActive] = useState(false);
  const [failed, setFailed] = useState(false);
  const leave = useRef<(() => void) | null>(null);
  const url = useMemo(() => new URL("/tap-verify-app", getApiUrl()).href, []);

  useEffect(() => {
    let alive = true;
    (async () => {
      if (Platform.OS !== "web") await Location.requestForegroundPermissionsAsync().catch(() => null);
      const t = await getAuthToken().catch(() => null);
      if (alive) setToken(t);
    })();
    return () => { alive = false; };
  }, []);

  // Browser preview only: the page is in a frame and its ✕ asks us to close.
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const onFrame = (e: MessageEvent) => { if (e.data === "tv-close") navigation.goBack(); };
    window.addEventListener("message", onFrame);
    return () => window.removeEventListener("message", onFrame);
  }, [navigation]);

  // Leaving ends the checks, so ask first and let the page seal the proof.
  usePreventRemove(active, ({ data }) => {
    Alert.alert("Stop checking?", "Checks only run while this screen is open.", [
      { text: "Stay", style: "cancel" },
      {
        text: "Stop and leave",
        onPress: () => {
          leave.current = () => navigation.dispatch(data.action);
          web.current?.injectJavaScript('window.dispatchEvent(new Event("tv-stop")); true;');
          setTimeout(() => setActive(false), 5000); // leave even if the network never answers
        },
      },
    ]);
  });
  useEffect(() => {
    if (active || !leave.current) return;
    const go = leave.current;
    leave.current = null;
    go();
  }, [active]);

  const onMessage = (event: { nativeEvent: { data: string } }) => {
    let m: { type?: string; active?: boolean; json?: string };
    try { m = JSON.parse(event.nativeEvent.data); } catch { return; }
    if (m.type === "state") setActive(!!m.active);
    else if (m.type === "close") navigation.goBack();
    else if (m.type === "proof" && m.json) void Share.share({ message: m.json });
    else if (m.type === "record") void Linking.openURL(new URL("/ledger#movement", getApiUrl()).href);
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top, paddingBottom: bottom }]}>
      {failed ? (
        <View style={styles.center}>
          <ThemedText style={styles.text}>Tap to Verify could not open. Check your internet and try again.</ThemedText>
          <Pressable style={styles.button} onPress={() => setFailed(false)} accessibilityRole="button">
            <ThemedText style={styles.buttonText}>Try again</ThemedText>
          </Pressable>
          <Pressable style={styles.link} onPress={() => { setActive(false); navigation.goBack(); }} accessibilityRole="button">
            <ThemedText style={styles.text}>Close</ThemedText>
          </Pressable>
        </View>
      ) : Platform.OS === "web" ? (
        React.createElement("iframe", {
          src: url,
          style: { border: 0, width: "100%", height: "100%" },
          allow: "geolocation; accelerometer; gyroscope; screen-wake-lock",
        })
      ) : token === undefined ? (
        <View style={styles.center}><ActivityIndicator size="large" color={Colors.travonyGreen} /></View>
      ) : (
        <WebView
          ref={web}
          source={{ uri: url }}
          style={styles.web}
          onMessage={onMessage}
          onError={() => setFailed(true)}
          onHttpError={(e) => { if (e.nativeEvent.url === url) setFailed(true); }}
          // The page reads the app's own sign-in; it never goes in the address.
          injectedJavaScriptBeforeContentLoaded={token
            ? `try { localStorage.setItem("travonyWebToken", ${JSON.stringify(token)}); } catch (e) {} true;`
            : `try { localStorage.removeItem("travonyWebToken"); } catch (e) {} true;`}
          javaScriptEnabled
          domStorageEnabled
          geolocationEnabled
          originWhitelist={["*"]}
          setSupportMultipleWindows={false}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: BG },
  web: { flex: 1, backgroundColor: BG },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: Spacing.xl, gap: Spacing.lg },
  text: { ...Typography.body, color: "#EEF5F2", textAlign: "center" },
  button: { minHeight: 48, paddingHorizontal: Spacing.xl, borderRadius: 24, justifyContent: "center", backgroundColor: Colors.travonyGreen },
  buttonText: { ...Typography.body, color: "#FFFFFF", fontWeight: "700" as const },
  link: { minHeight: 48, justifyContent: "center" },
});
