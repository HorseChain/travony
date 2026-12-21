import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { useScreenOptions } from "@/hooks/useScreenOptions";

import DriverProfileScreen from "@/screens/driver/DriverProfileScreen";
import DriverPersonalInfoScreen from "@/screens/driver/DriverPersonalInfoScreen";
import DriverVehicleDetailsScreen from "@/screens/driver/DriverVehicleDetailsScreen";
import DriverDocumentsScreen from "@/screens/driver/DriverDocumentsScreen";
import DriverPaymentSettingsScreen from "@/screens/driver/DriverPaymentSettingsScreen";
import DriverRatingsScreen from "@/screens/driver/DriverRatingsScreen";
import DriverAppSettingsScreen from "@/screens/driver/DriverAppSettingsScreen";
import BroadcastSelfTestScreen from "@/screens/driver/BroadcastSelfTestScreen";
import DriverHelpScreen from "@/screens/driver/DriverHelpScreen";
import MessagesScreen from "@/screens/MessagesScreen";
import RideTruthScreen from "@/screens/RideTruthScreen";
import GhostModeScreen from "@/screens/GhostModeScreen";
import AboutNetworkScreen from "@/screens/AboutNetworkScreen";
import NetworkAnalyticsScreen from "@/screens/NetworkAnalyticsScreen";
import CommunityPrestigeScreen from "@/screens/CommunityPrestigeScreen";
import FeedbackScreen from "@/screens/FeedbackScreen";
import FindFriendsScreen from "@/screens/FindFriendsScreen";
import ActivityCentreScreen from "@/screens/ActivityCentreScreen";
import RewardsScreen from "@/screens/RewardsScreen";
import HrsScreen from "@/screens/HrsScreen";
import FollowListScreen from "@/screens/FollowListScreen";
import ClaudeAgentScreen from "@/screens/ClaudeAgentScreen";
import NotificationsScreen from "@/screens/NotificationsScreen";

export type DriverProfileStackParamList = {
  DriverProfile: undefined;
  DriverPersonalInfo: undefined;
  DriverVehicleDetails: undefined;
  DriverDocuments: undefined;
  DriverPaymentSettings: undefined;
  DriverRatings: undefined;
  DriverAppSettings: undefined;
  BroadcastSelfTest: undefined;
  DriverHelp: undefined;
  DriverMessages: undefined;
  DriverRideTruth: undefined;
  DriverGhostMode: undefined;
  AboutNetwork: undefined;
  NetworkAnalytics: undefined;
  CommunityPrestige: undefined;
  Feedback: undefined;
  FindFriends: undefined;
  ActivityCentre: undefined;
  Rewards: undefined;
  Hrs: undefined;
  FollowList: { mode: "followers" | "following" };
  TravonyAI: undefined;
  DriverNotifications: undefined;
};

const Stack = createNativeStackNavigator<DriverProfileStackParamList>();

export default function DriverProfileStackNavigator() {
  const screenOptions = useScreenOptions();

  return (
    <Stack.Navigator screenOptions={screenOptions}>
      <Stack.Screen
        name="DriverProfile"
        component={DriverProfileScreen}
        options={{ headerTitle: "Profile" }}
      />
      <Stack.Screen
        name="DriverPersonalInfo"
        component={DriverPersonalInfoScreen}
        options={{ headerTitle: "Personal Information" }}
      />
      <Stack.Screen
        name="DriverVehicleDetails"
        component={DriverVehicleDetailsScreen}
        options={{ headerTitle: "Vehicle Details" }}
      />
      <Stack.Screen
        name="DriverDocuments"
        component={DriverDocumentsScreen}
        options={{ headerTitle: "Documents" }}
      />
      <Stack.Screen
        name="DriverPaymentSettings"
        component={DriverPaymentSettingsScreen}
        options={{ headerTitle: "Payment Settings" }}
      />
      <Stack.Screen
        name="DriverRatings"
        component={DriverRatingsScreen}
        options={{ headerTitle: "Ratings & Reviews" }}
      />
      <Stack.Screen
        name="DriverAppSettings"
        component={DriverAppSettingsScreen}
        options={{ headerTitle: "App Settings" }}
      />
      <Stack.Screen
        name="BroadcastSelfTest"
        component={BroadcastSelfTestScreen}
        options={{ headerTitle: "Broadcast Self-Test" }}
      />
      <Stack.Screen
        name="DriverHelp"
        component={DriverHelpScreen}
        options={{ headerTitle: "Help & Support" }}
      />
      <Stack.Screen
        name="DriverMessages"
        component={MessagesScreen}
        options={{ headerTitle: "Messages" }}
      />
      <Stack.Screen
        name="DriverNotifications"
        component={NotificationsScreen}
        options={{ headerTitle: "Notifications" }}
      />
      <Stack.Screen
        name="DriverRideTruth"
        component={RideTruthScreen}
        options={{ headerTitle: "Ride Truth Engine" }}
      />
      <Stack.Screen
        name="DriverGhostMode"
        component={GhostModeScreen}
        options={{ headerTitle: "Ghost Mode" }}
      />
      <Stack.Screen
        name="AboutNetwork"
        component={AboutNetworkScreen}
        options={{ headerTitle: "About the Network" }}
      />
      <Stack.Screen
        name="NetworkAnalytics"
        component={NetworkAnalyticsScreen}
        options={{ headerTitle: "Network Analytics" }}
      />
      <Stack.Screen
        name="CommunityPrestige"
        component={CommunityPrestigeScreen}
        options={{ headerTitle: "Community Prestige" }}
      />
      <Stack.Screen
        name="Feedback"
        component={FeedbackScreen}
        options={{ headerTitle: "Share Feedback" }}
      />
      <Stack.Screen
        name="FindFriends"
        component={FindFriendsScreen}
        options={{ headerTitle: "Find friends" }}
      />
      <Stack.Screen
        name="ActivityCentre"
        component={ActivityCentreScreen}
        options={{ headerTitle: "Activity centre" }}
      />
      <Stack.Screen
        name="Rewards"
        component={RewardsScreen}
        options={{ headerTitle: "Rewards" }}
      />
      <Stack.Screen
        name="Hrs"
        component={HrsScreen}
        options={{ headerTitle: "HRS" }}
      />
      <Stack.Screen
        name="FollowList"
        component={FollowListScreen}
        options={{ headerTitle: "Followers" }}
      />
      <Stack.Screen
        name="TravonyAI"
        component={ClaudeAgentScreen}
        options={{ headerShown: false }}
      />
    </Stack.Navigator>
  );
}
