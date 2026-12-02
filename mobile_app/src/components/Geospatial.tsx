// Geospatial tab: the current Philippine month's map only (like Streamlit,
// no month picker). Counts come from public.hospital_barangay_cases; the
// incidence colours use the same rules as Streamlit (lib/incidence.ts).

import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import MapView, { Callout, Marker } from "react-native-maps";
import Ionicons from "@expo/vector-icons/Ionicons";

import { supabase } from "../lib/supabase";
import { getCurrentUserProfile } from "../lib/user";
import {
  buildIncidenceRows,
  fetchPopulation,
  LEVEL_COLORS,
  markerSize,
  psgcDigits,
} from "../lib/incidence";
import type { BarangayCount, IncidenceSummary, Population } from "../lib/incidence";
import { manilaYearMonth, monthLabel } from "../lib/time";

type GeospatialProps = { role?: string };

type Hospital = { name: string; latitude: number | null; longitude: number | null };

type MonthKey = { year: number; month: number };

const DEFAULT_REGION = {
  latitude: 10.3157,
  longitude: 123.8854,
  latitudeDelta: 0.3,
  longitudeDelta: 0.3,
};

const LEGEND: { label: string; color: string }[] = [
  { label: "Low", color: LEVEL_COLORS.Low },
  { label: "Moderate", color: LEVEL_COLORS.Moderate },
  { label: "High", color: LEVEL_COLORS.High },
  { label: "No cases", color: LEVEL_COLORS["No cases"] },
  { label: "No population data", color: LEVEL_COLORS.Unavailable },
];

async function loadCounts(year: number, month: number): Promise<BarangayCount[]> {
  const { data, error } = await supabase.rpc("hospital_barangay_cases", { p_year: year, p_month: month });
  if (error) throw new Error(error.message);
  return ((data ?? []) as any[]).map((row) => ({
    barangay_key: String(row.barangay_key),
    province: row.province ?? "",
    city: row.city ?? "",
    barangay: row.barangay ?? "",
    latitude: row.latitude === null || row.latitude === undefined ? null : Number(row.latitude),
    longitude: row.longitude === null || row.longitude === undefined ? null : Number(row.longitude),
    cases: Number(row.cases) || 0,
  }));
}

function hasCoordinates(row: { latitude: number | null; longitude: number | null }): boolean {
  return (
    row.latitude !== null && row.longitude !== null &&
    Number.isFinite(row.latitude) && Number.isFinite(row.longitude) &&
    Math.abs(row.latitude) <= 90 && Math.abs(row.longitude) <= 180
  );
}

function formatNumber(value: number | null, digits = 2): string {
  if (value === null) return "Unavailable";
  return value.toLocaleString(undefined, { maximumFractionDigits: digits });
}

export default function Geospatial(_props: GeospatialProps) {
  const mapRef = useRef<MapView | null>(null);
  const [period, setPeriod] = useState<MonthKey>(() => manilaYearMonth());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [hospital, setHospital] = useState<Hospital | null>(null);
  const [summary, setSummary] = useState<IncidenceSummary | null>(null);
  const [catalogSize, setCatalogSize] = useState(0);

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError("");

    try {
      const profile = await getCurrentUserProfile();
      if (!profile.hospitalId) {
        throw new Error("Your account is not assigned to a hospital.");
      }

      const { data: hospitalRow } = await supabase
        .from("hospitals")
        .select("hospital_name, latitude, longitude")
        .eq("hospital_id", profile.hospitalId)
        .maybeSingle();

      setHospital({
        name: hospitalRow?.hospital_name ?? profile.hospitalName ?? "Your hospital",
        latitude: hospitalRow?.latitude === null || hospitalRow?.latitude === undefined ? null : Number(hospitalRow.latitude),
        longitude: hospitalRow?.longitude === null || hospitalRow?.longitude === undefined ? null : Number(hospitalRow.longitude),
      });

      const reportMonth = manilaYearMonth();
      setPeriod(reportMonth);
      const current = await loadCounts(reportMonth.year, reportMonth.month);

      const codes = current.map((row) => row.barangay_key).filter((key) => psgcDigits(key));
      const results = await Promise.allSettled(codes.map((code) => fetchPopulation(code)));
      const populations: Record<string, Population | null> = {};
      results.forEach((result, index) => {
        populations[codes[index]] = result.status === "fulfilled" ? result.value : null;
      });

      setCatalogSize(current.length);
      setSummary(buildIncidenceRows(current, {}, populations));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to load geospatial data.");
      setSummary(null);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const rows = summary?.rows ?? [];
  const mapped = rows.filter(hasCoordinates);
  const maxIncidence = Math.max(0, ...rows.map((r) => r.incidence ?? 0));

  useEffect(() => {
    const points = mapped.map((r) => ({ latitude: r.latitude as number, longitude: r.longitude as number }));
    if (hospital && hasCoordinates(hospital)) {
      points.push({ latitude: hospital.latitude as number, longitude: hospital.longitude as number });
    }
    if (points.length > 0 && mapRef.current) {
      setTimeout(() => {
        mapRef.current?.fitToCoordinates(points, {
          edgePadding: { top: 60, right: 60, bottom: 60, left: 60 },
          animated: true,
        });
      }, 300);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summary, hospital]);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color="#2563eb" />
        <Text style={styles.muted}>Loading map...</Text>
      </View>
    );
  }

  return (
    <ScrollView
      style={styles.container}
      contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} colors={["#2563eb"]} />}
    >
      <Text style={styles.eyebrow}>GEOSPATIAL</Text>
      <Text style={styles.title}>Pneumonia Case Map</Text>
      <View style={styles.metaRow}>
        <View style={styles.monthChip}>
          <Ionicons name="calendar-outline" size={13} color="#ffffff" />
          <Text style={styles.monthText}>{monthLabel(period.year, period.month)}</Text>
        </View>
        {hospital ? <Text style={styles.muted} numberOfLines={1}>{hospital.name}</Text> : null}
      </View>

      {error ? (
        <View style={styles.warning}>
          <Ionicons name="warning-outline" size={18} color="#b45309" />
          <Text style={styles.warningText}>{error}</Text>
        </View>
      ) : catalogSize === 0 ? (
        <View style={styles.emptyCard}>
          <Text style={styles.muted}>No patient records with barangay addresses exist for this hospital yet.</Text>
        </View>
      ) : (
        <>
          <View style={styles.mapCard}>
            <MapView ref={mapRef} style={styles.map} initialRegion={DEFAULT_REGION}>
              {mapped.map((row) => {
                const size = markerSize(row.incidence, maxIncidence);
                return (
                  <Marker
                    key={row.key}
                    coordinate={{ latitude: row.latitude as number, longitude: row.longitude as number }}
                    tracksViewChanges={false}
                  >
                    <View
                      style={[
                        styles.dot,
                        { width: size * 2, height: size * 2, borderRadius: size, backgroundColor: LEVEL_COLORS[row.level] },
                      ]}
                    />
                    <Callout>
                      <View style={styles.callout}>
                        <Text style={styles.calloutTitle}>{row.label}</Text>
                        <Text style={styles.calloutText}>{row.level} · {row.cases} new case{row.cases === 1 ? "" : "s"}</Text>
                        <Text style={styles.calloutText}>Incidence / 100k: {formatNumber(row.incidence)}</Text>
                      </View>
                    </Callout>
                  </Marker>
                );
              })}
              {hospital && hasCoordinates(hospital) ? (
                <Marker
                  coordinate={{ latitude: hospital.latitude as number, longitude: hospital.longitude as number }}
                  title="Your hospital"
                  description={hospital.name}
                  pinColor="#2563eb"
                />
              ) : null}
            </MapView>
          </View>

          <View style={styles.legend}>
            {LEGEND.map((item) => (
              <View key={item.label} style={styles.legendItem}>
                <View style={[styles.legendDot, { backgroundColor: item.color }]} />
                <Text style={styles.legendText}>{item.label}</Text>
              </View>
            ))}
          </View>
          <Text style={styles.caption}>
            Tap a marker for details. Colours show relative hospital-recorded incidence, not clinical severity.
          </Text>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, justifyContent: "center", alignItems: "center", backgroundColor: "#f8fafc", gap: 10 },
  container: { flex: 1, backgroundColor: "#f8fafc" },
  content: { padding: 20, paddingTop: 56, paddingBottom: 32 },
  eyebrow: { fontSize: 11, fontWeight: "800", letterSpacing: 1.5, color: "#2563eb" },
  title: { fontSize: 24, fontWeight: "800", color: "#0f172a", marginTop: 6 },
  metaRow: { flexDirection: "row", alignItems: "center", gap: 10, marginTop: 12 },
  monthChip: {
    flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 12, paddingVertical: 7,
    borderRadius: 999, backgroundColor: "#2563eb",
  },
  monthText: { fontSize: 12, fontWeight: "700", color: "#ffffff" },
  muted: { flexShrink: 1, fontSize: 13, color: "#64748b" },
  caption: { fontSize: 11, lineHeight: 16, color: "#64748b", marginTop: 8 },
  warning: {
    flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: "#fffbeb",
    borderColor: "#fde68a", borderWidth: 1, borderRadius: 12, padding: 12, marginTop: 14,
  },
  warningText: { flex: 1, fontSize: 12, color: "#92400e" },
  emptyCard: {
    backgroundColor: "#ffffff", borderRadius: 14, borderWidth: 1, borderStyle: "dashed",
    borderColor: "#cbd5e1", padding: 16, marginTop: 14,
  },
  mapCard: { height: 520, borderRadius: 16, overflow: "hidden", marginTop: 14, borderWidth: 1, borderColor: "#e2e8f0" },
  map: { flex: 1 },
  dot: { borderColor: "#ffffff", borderWidth: 1, opacity: 0.85 },
  callout: { width: 220, padding: 4 },
  calloutTitle: { fontSize: 13, fontWeight: "800", color: "#0f172a", marginBottom: 4 },
  calloutText: { fontSize: 12, color: "#334155" },
  legend: { flexDirection: "row", flexWrap: "wrap", gap: 10, marginTop: 12 },
  legendItem: { flexDirection: "row", alignItems: "center", gap: 5 },
  legendDot: { width: 10, height: 10, borderRadius: 5 },
  legendText: { fontSize: 11, color: "#475569" },
});
