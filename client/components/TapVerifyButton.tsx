/** The green circle that starts Tap to Verify (same as on noderoad.net). */
import React from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { ThemedText } from "@/components/ThemedText";
import { Colors, Shadows, Spacing } from "@/constants/theme";

export function TapVerifyButton({ onPress }: { onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel="Tap to verify"
      style={({ pressed }) => [styles.ring, { transform: [{ scale: pressed ? 0.94 : 1 }] }]}
    >
      <View style={styles.core}>
        <ThemedText style={styles.label}>{"Tap to\nverify"}</ThemedText>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  ring: {
    width: 104,
    height: 104,
    borderRadius: 52,
    alignItems: "center",
    justifyContent: "center",
    alignSelf: "center",
    backgroundColor: Colors.travonyGreen + "2E",
    marginBottom: Spacing.sm,
  },
  core: {
    width: 84,
    height: 84,
    borderRadius: 42,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: Colors.travonyGreen,
    ...Shadows.card,
  },
  label: {
    color: "#FFFFFF",
    fontSize: 15,
    lineHeight: 18,
    fontWeight: "800" as const,
    textAlign: "center",
  },
});
