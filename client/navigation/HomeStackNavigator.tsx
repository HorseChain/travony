import React from "react";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import HookFeedScreen from "@/screens/HookFeedScreen";
import AssistantHomeScreen from "@/screens/AssistantHomeScreen";
import HomeScreen from "@/screens/HomeScreen";
import SelectLocationScreen from "@/screens/SelectLocationScreen";
import ConfirmRideScreen from "@/screens/ConfirmRideScreen";
import ActiveRideScreen from "@/screens/ActiveRideScreen";
import GoLiveScreen from "@/screens/GoLiveScreen";
import RatingScreen from "@/screens/RatingScreen";
import InvoiceScreen from "@/screens/InvoiceScreen";
import OpenClawScreen from "@/screens/OpenClawScreen";
import HubDetailScreen from "@/screens/HubDetailScreen";
import CoffeeScreen from "@/screens/CoffeeScreen";
import ScheduledArrivalsScreen from "@/screens/ScheduledArrivalsScreen";
import NameTheMomentScreen from "@/screens/NameTheMomentScreen";
import PrayerRidesScreen from "@/screens/PrayerRidesScreen";
import CarProfileScreen from "@/screens/CarProfileScreen";
import StreamHighlightsScreen from "@/screens/StreamHighlightsScreen";
import ClipPlayerScreen from "@/screens/ClipPlayerScreen";
import CarChatScreen from "@/screens/CarChatScreen";
import TravonyTVScreen from "@/screens/TravonyTVScreen";
import TapVerifyScreen from "@/screens/TapVerifyScreen";
import { useScreenOptions } from "@/hooks/useScreenOptions";

export type HomeStackParamList = {
  // The chat — the single front door of T Ride. Booking handoffs
  // (SelectLocation, Book Again) land here with a chosen drop-off.
  Home: {
    selectedLocation?: {
      type: "pickup" | "dropoff";
      address: string;
      lat: number;
      lng: number;
    };
    selectedPickup?: {
      address: string;
      lat: number;
      lng: number;
    };
  } | undefined;
  // Old discovery feed. Still registered so nothing that links to it crashes,
  // but it is no longer the landing screen.
  HookFeed: undefined;
  // Alias of the chat for older links.
  AssistantHome: {
    selectedLocation?: {
      type: "pickup" | "dropoff";
      address: string;
      lat: number;
      lng: number;
    };
    selectedPickup?: {
      address: string;
      lat: number;
      lng: number;
    };
  } | undefined;
  MapHome: {
    selectedLocation?: {
      type: "pickup" | "dropoff";
      address: string;
      lat: number;
      lng: number;
    };
    selectedPickup?: {
      address: string;
      lat: number;
      lng: number;
    };
  } | undefined;
  SelectLocation: { type: "pickup" | "dropoff" };
  ConfirmRide: {
    pickup: { address: string; lat: number; lng: number };
    dropoff: { address: string; lat: number; lng: number };
  };
  ActiveRide: { rideId: string };
  GoLive: { rideId?: string; postId?: string };
  Rating: { rideId: string; driverId: string; driverName: string };
  Invoice: { rideId: string };
  OpenClaw: { variant: "rider" };
  HubDetail: { hubId: string; hubName: string };
  Coffee: undefined;
  ScheduledArrivals: undefined;
  NameTheMoment: { initialKind?: "airport" | "arrive" | "mosque" } | undefined;
  PrayerRides: undefined;
  // Talking-car persona: public car profile + talk-to-the-car chat
  CarProfile: { vehicleId: string };
  CarChat: { vehicleId: string; personaName?: string };
  // Post-stream highlight clip review + playback
  StreamHighlights: { postId: string };
  ClipPlayer: { clipId?: string; feedPostId?: string; title?: string; previewToken?: string };
  // Travony TV — full-screen WebView channel of live rides
  TravonyTV: undefined;
  TapVerify: undefined;
};

const Stack = createNativeStackNavigator<HomeStackParamList>();

export default function HomeStackNavigator() {
  const screenOptions = useScreenOptions();

  return (
    <Stack.Navigator screenOptions={screenOptions}>
      {/* Chat-first home: one conversation, everything else in the side menu */}
      <Stack.Screen
        name="Home"
        component={AssistantHomeScreen}
        options={{ headerShown: false }}
      />
      <Stack.Screen
        name="HookFeed"
        component={HookFeedScreen}
        options={{ headerShown: false }}
      />
      <Stack.Screen
        name="AssistantHome"
        component={AssistantHomeScreen}
        options={{ headerShown: false }}
      />
      <Stack.Screen
        name="MapHome"
        component={HomeScreen}
        options={{ headerShown: false }}
      />
      <Stack.Screen
        name="SelectLocation"
        component={SelectLocationScreen}
        options={{ headerTitle: "Select Location" }}
      />
      <Stack.Screen
        name="ConfirmRide"
        component={ConfirmRideScreen}
        options={{ headerTitle: "Confirm Ride" }}
      />
      <Stack.Screen
        name="ActiveRide"
        component={ActiveRideScreen}
        options={{ headerShown: false }}
      />
      <Stack.Screen
        name="GoLive"
        component={GoLiveScreen}
        options={{ headerShown: false, presentation: "fullScreenModal" }}
      />
      <Stack.Screen
        name="Rating"
        component={RatingScreen}
        options={{
          headerTitle: "Rate Your Ride",
          presentation: "modal",
        }}
      />
      <Stack.Screen
        name="Invoice"
        component={InvoiceScreen}
        options={{
          headerTitle: "Payment Receipt",
          presentation: "modal",
        }}
      />
      <Stack.Screen
        name="OpenClaw"
        component={OpenClawScreen}
        options={{ headerTitle: "Network Hubs" }}
      />
      <Stack.Screen
        name="HubDetail"
        component={HubDetailScreen}
        options={({ route }: any) => ({ headerTitle: route.params?.hubName || "Hub" })}
      />
      <Stack.Screen
        name="Coffee"
        component={CoffeeScreen}
        options={{ headerTitle: "Coffee" }}
      />
      <Stack.Screen
        name="ScheduledArrivals"
        component={ScheduledArrivalsScreen}
        options={{ headerTitle: "On-Time Arrivals" }}
      />
      <Stack.Screen
        name="NameTheMoment"
        component={NameTheMomentScreen}
        options={{ headerTitle: "Name the Moment" }}
      />
      <Stack.Screen
        name="PrayerRides"
        component={PrayerRidesScreen}
        options={{ headerTitle: "Prayer Rides" }}
      />
      <Stack.Screen
        name="StreamHighlights"
        component={StreamHighlightsScreen}
        options={{ headerShown: false, gestureEnabled: false }}
      />
      <Stack.Screen
        name="ClipPlayer"
        component={ClipPlayerScreen}
        options={{ headerShown: false }}
      />
      <Stack.Screen
        name="CarProfile"
        component={CarProfileScreen}
        options={{ headerShown: false }}
      />
      <Stack.Screen
        name="CarChat"
        component={CarChatScreen}
        options={{ headerShown: false }}
      />
      <Stack.Screen
        name="TravonyTV"
        component={TravonyTVScreen}
        options={{ headerShown: false, presentation: "modal" }}
      />
      <Stack.Screen
        name="TapVerify"
        component={TapVerifyScreen}
        options={{ headerShown: false }}
      />
    </Stack.Navigator>
  );
}
