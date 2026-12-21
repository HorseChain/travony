import React, { useState } from "react";
import {
  View,
  Pressable,
  ActivityIndicator,
  StyleSheet,
  Platform,
  StyleProp,
  ViewStyle,
} from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";

import { ThemedText } from "@/components/ThemedText";
import { useTheme } from "@/hooks/useTheme";

// ============================================================================
// Travony CW-1 ("Calm Water") — the only controls the rider chat may use.
//   A  CW1Button (primary)        one per card, state-advancing actions
//   B  CW1Button (secondary)      reversal / optional actions
//   C  CW1Pill                    one-tap conversation starters and replies
//   D  CW1DisclosureLink          reveals detail, never a transaction
//   E  CW1Switch                  instant on/off modes, no Save button
// Every target is at least 48px and rows keep 8px or more between targets.
// ============================================================================

export const CW1 = {
  minTarget: 48,
  gap: 8,
  stackGap: 12,
  primaryHeight: 52,
  secondaryHeight: 48,
  radius: 14,
  pillRadius: 16,
  pressScale: 0.985,
  disabledOpacity: 0.38,
  easing: "cubic-bezier(0.22, 1, 0.36, 1)",
};

function useCW1Colors() {
  const { theme, isDark } = useTheme();
  return {
    theme,
    isDark,
    fill: isDark ? "#FFFFFF" : "#111111",
    fillHover: isDark ? "#F2F2F2" : "#1C1C1C",
    onFill: isDark ? "#111111" : "#FFFFFF",
    hairline: isDark ? "rgba(255,255,255,0.18)" : "rgba(0,0,0,0.12)",
    hoverWash: isDark ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.04)",
  };
}

/** Web-only extras (transition, hover lift, focus ring). Ignored on native. */
function webStyle(extra: Record<string, unknown>): StyleProp<ViewStyle> {
  return (Platform.OS === "web" ? extra : null) as StyleProp<ViewStyle>;
}

const webTransition = {
  transitionProperty: "transform, background-color, box-shadow, opacity",
  transitionDuration: "180ms",
  transitionTimingFunction: CW1.easing,
};

// ----------------------------------------------------------------------------
// A + B — Button with the six states: default, hover, pressed, focus-visible,
// loading and disabled.
// ----------------------------------------------------------------------------
export function CW1Button({
  label,
  onPress,
  variant = "primary",
  loading = false,
  loadingLabel,
  disabled = false,
  disabledReason,
  style,
}: {
  /** 24 characters or fewer so it never wraps. */
  label: string;
  onPress?: () => void;
  variant?: "primary" | "secondary";
  loading?: boolean;
  /** Calm status copy shown while the action runs, e.g. "Securing your ride...". */
  loadingLabel?: string;
  disabled?: boolean;
  /** Replaces the label while disabled so the person knows why. */
  disabledReason?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const c = useCW1Colors();
  const [restingWidth, setRestingWidth] = useState<number | undefined>();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const primary = variant === "primary";
  const inactive = disabled || loading;
  const shown = loading ? loadingLabel || label : disabled && disabledReason ? disabledReason : label;
  const textColor = primary ? c.onFill : c.theme.text;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={shown}
      accessibilityState={{ disabled: inactive, busy: loading }}
      onPress={inactive ? undefined : onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onLayout={(e) => {
        // Remember the resting width so the card never jumps while loading.
        if (!loading && !disabled) setRestingWidth(e.nativeEvent.layout.width);
      }}
      style={({ pressed }) => [
        styles.button,
        {
          height: primary ? CW1.primaryHeight : CW1.secondaryHeight,
          borderRadius: CW1.radius,
          backgroundColor: primary ? (hovered && !inactive ? c.fillHover : c.fill) : "transparent",
          borderWidth: primary ? 0 : 1,
          borderColor: c.hairline,
          opacity: disabled ? CW1.disabledOpacity : 1,
          minWidth: loading ? restingWidth : undefined,
          transform: [{ scale: pressed && !inactive ? CW1.pressScale : 1 }],
        },
        !primary && hovered && !inactive ? { backgroundColor: c.hoverWash } : null,
        webStyle({
          ...webTransition,
          cursor: inactive ? "default" : "pointer",
          pointerEvents: loading ? "none" : "auto",
          boxShadow: hovered && !inactive ? "0 1px 2px rgba(0,0,0,0.18)" : "none",
          outlineStyle: focused ? "solid" : "none",
          outlineWidth: focused ? 2 : 0,
          outlineOffset: 2,
          outlineColor: c.theme.primary,
        }),
        style,
      ]}
    >
      {loading ? <ActivityIndicator size="small" color={textColor} style={styles.spinner} /> : null}
      <ThemedText
        numberOfLines={1}
        style={[styles.buttonText, { color: textColor, opacity: loading ? 0.72 : 1 }]}
      >
        {shown}
      </ThemedText>
    </Pressable>
  );
}

/** Stacks a secondary above the primary with 12px between, the thumb-zone order. */
export function CW1ActionStack({ children }: { children: React.ReactNode }) {
  return <View style={styles.stack}>{children}</View>;
}

// ----------------------------------------------------------------------------
// C — Moment pill. With a subtitle it is the first-screen starter; without
// one it is a compact one-tap reply.
// ----------------------------------------------------------------------------
export function CW1Pill({
  title,
  subtitle,
  icon,
  onPress,
  disabled = false,
  style,
}: {
  title: string;
  subtitle?: string;
  icon?: string;
  onPress: () => void;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const c = useCW1Colors();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={subtitle ? `${title}. ${subtitle}` : title}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={({ pressed }) => [
        styles.pill,
        subtitle ? styles.pillTall : styles.pillCompact,
        {
          backgroundColor: hovered && !disabled ? c.hoverWash : c.theme.backgroundDefault,
          borderColor: c.hairline,
          opacity: disabled ? CW1.disabledOpacity + 0.3 : 1,
          transform: [{ scale: pressed && !disabled ? CW1.pressScale : 1 }],
        },
        webStyle({
          ...webTransition,
          cursor: disabled ? "default" : "pointer",
          outlineStyle: focused ? "solid" : "none",
          outlineWidth: focused ? 2 : 0,
          outlineOffset: 2,
          outlineColor: c.theme.primary,
        }),
        style,
      ]}
    >
      <View style={styles.pillTitleRow}>
        {icon ? <Ionicons name={icon as any} size={16} color={c.theme.primary} /> : null}
        <ThemedText numberOfLines={1} style={styles.pillTitle}>
          {title}
        </ThemedText>
      </View>
      {subtitle ? (
        <ThemedText numberOfLines={1} style={[styles.pillSubtitle, { color: c.theme.textMuted }]}>
          {subtitle}
        </ThemedText>
      ) : null}
    </Pressable>
  );
}

// ----------------------------------------------------------------------------
// D — Inline disclosure link. Text plus a chevron that turns over when open.
// ----------------------------------------------------------------------------
export function CW1DisclosureLink({
  label,
  expanded = false,
  onPress,
}: {
  label: string;
  expanded?: boolean;
  onPress: () => void;
}) {
  const { theme } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.link,
        { opacity: pressed ? 0.7 : 1 },
        webStyle({ cursor: "pointer", transitionProperty: "opacity", transitionDuration: "180ms" }),
      ]}
    >
      <ThemedText style={[styles.linkText, { color: theme.primary }]}>{label}</ThemedText>
      <Ionicons
        name="chevron-down"
        size={16}
        color={theme.primary}
        style={{ transform: [{ rotate: expanded ? "180deg" : "0deg" }] }}
      />
    </Pressable>
  );
}

// ----------------------------------------------------------------------------
// E — Binary mode switch. Changes instantly and says what it does.
// ----------------------------------------------------------------------------
export function CW1Switch({
  label,
  subtitle,
  value,
  onValueChange,
  disabled = false,
  disabledReason,
}: {
  label: string;
  subtitle?: string;
  value: boolean;
  onValueChange: (next: boolean) => void;
  disabled?: boolean;
  /** Shown instead of the subtitle while disabled. */
  disabledReason?: string;
}) {
  const c = useCW1Colors();
  const [focused, setFocused] = useState(false);
  const note = disabled && disabledReason ? disabledReason : subtitle;
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => onValueChange(!value)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={[
        styles.switchRow,
        { opacity: disabled ? CW1.disabledOpacity + 0.3 : 1 },
        webStyle({
          cursor: disabled ? "default" : "pointer",
          outlineStyle: focused ? "solid" : "none",
          outlineWidth: focused ? 2 : 0,
          outlineOffset: 2,
          outlineColor: c.theme.primary,
        }),
      ]}
    >
      <View style={styles.switchText}>
        <ThemedText style={styles.switchLabel}>{label}</ThemedText>
        {note ? (
          <ThemedText style={[styles.switchNote, { color: c.theme.textMuted }]}>{note}</ThemedText>
        ) : null}
      </View>
      <View
        style={[
          styles.track,
          {
            backgroundColor: value ? c.theme.primary : c.theme.backgroundSecondary,
            justifyContent: value ? "flex-end" : "flex-start",
          },
        ]}
      >
        <View style={styles.thumb} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    alignSelf: "stretch",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  buttonText: {
    fontSize: 16,
    lineHeight: 22,
    fontWeight: "600",
  },
  spinner: {
    marginEnd: 8,
  },
  stack: {
    alignSelf: "stretch",
    gap: CW1.stackGap,
    marginTop: CW1.stackGap,
  },
  pill: {
    borderRadius: CW1.pillRadius,
    borderWidth: 1,
    padding: 14,
    justifyContent: "center",
  },
  pillTall: {
    minHeight: 72,
    gap: 2,
  },
  pillCompact: {
    minHeight: CW1.minTarget,
    paddingVertical: 10,
  },
  pillTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  pillTitle: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: "700",
    flexShrink: 1,
  },
  pillSubtitle: {
    fontSize: 13,
    lineHeight: 18,
  },
  link: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    gap: 4,
    minHeight: CW1.minTarget,
  },
  linkText: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: "500",
  },
  switchRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 16,
    minHeight: 56,
    paddingVertical: 8,
  },
  switchText: {
    flex: 1,
    gap: 2,
  },
  switchLabel: {
    fontSize: 15,
    lineHeight: 20,
    fontWeight: "600",
  },
  switchNote: {
    fontSize: 13,
    lineHeight: 18,
  },
  track: {
    width: 52,
    height: 32,
    borderRadius: 16,
    padding: 2,
    flexDirection: "row",
    alignItems: "center",
  },
  thumb: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: "#FFFFFF",
  },
});
