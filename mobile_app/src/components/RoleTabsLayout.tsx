
import { Tabs } from "expo-router";
import Ionicons from "@expo/vector-icons/Ionicons";

import { useLateCount, useLateCountRefresh } from "../lib/lateBadge";

export default function RoleTabsLayout({ lateBadge = false }: { lateBadge?: boolean }) {
  useLateCountRefresh(lateBadge);
  const late = useLateCount();

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: "#2563eb",
        tabBarInactiveTintColor: "#64748b",
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: "Dashboard",
          tabBarIcon: ({ color, size }) => (
            <Ionicons name="home-outline" size={size} color={color} />
          ),
        }}
      />

      <Tabs.Screen
        name="schedule"
        options={{
          title: "Schedule",
          tabBarBadge: lateBadge && late > 0 ? late : undefined,
          tabBarBadgeStyle: { backgroundColor: "#f59e0b", color: "#ffffff" },
          tabBarIcon: ({ color, size }) => (
            <Ionicons name="calendar-outline" size={size} color={String(color)} />
          ),
        }}
      />

      <Tabs.Screen
        name="geospatial"
        options={{
          title: "Geospatial",
          tabBarIcon: ({ color, size }) => (
            <Ionicons name="map-outline" size={size} color={color} />
          ),
        }}
      />

      <Tabs.Screen
        name="profile"
        options={{
          title: "Profile",
          tabBarIcon: ({ color, size }) => (
            <Ionicons name="person-outline" size={size} color={color} />
          ),
        }}
      />
    </Tabs>
  );
}