import { useRef, useState, useCallback, useEffect } from "react";
import {
  ActivityIndicator,
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import { WebView } from "react-native-webview";
import ScrimDepth from "./modules/scrim-depth";
import ScrimScan from "./modules/scrim-scan";
import ScrimMeter from "./modules/scrim-meter";
import ScrimArSun from "./modules/scrim-arsun";
import ScrimRoomPlan from "./modules/scrim-roomplan";

const DEPTH_SUPPORTED = (() => {
  try { return Platform.OS === "ios" && Boolean(ScrimDepth?.isSupported()); }
  catch { return false; }
})();
const MOGE_SUPPORTED = (() => {
  try { return Platform.OS === "ios" && Boolean(ScrimDepth?.mogeSupported?.()); }
  catch { return false; }
})();
const SCAN_SUPPORTED = (() => {
  try { return Platform.OS === "ios" && Boolean(ScrimScan?.isSupported()); }
  catch { return false; }
})();
const ARSUN_SUPPORTED = (() => {
  try { return Platform.OS === "ios" && Boolean(ScrimArSun?.isSupported()); }
  catch { return false; }
})();
const ROOM_SUPPORTED = (() => {
  try { return Platform.OS === "ios" && Boolean(ScrimRoomPlan?.isSupported()); }
  catch { return false; }
})();

const APP_URL = "https://scrim.amitkehar-portfolio.workers.dev";
const PAPER = "#0D0C12";
const INK = "#F4EFE6";
const OCHRE = "#E8A33D";
const MUTED = "#A59E90";

export default function App() {
  return (
    <SafeAreaProvider>
      <Shell />
    </SafeAreaProvider>
  );
}

function Shell() {
  const webRef = useRef(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);

  const routeRequest = useCallback((req) => {
    if (req.url.startsWith(APP_URL) || req.url.startsWith("about:")) return true;
    Linking.openURL(req.url).catch(() => {});
    return false;
  }, []);

  const retry = useCallback(() => {
    setFailed(false);
    setLoading(true);
    webRef.current?.reload();
  }, []);

  useEffect(() => {
    if (!failed) return;
    const t = setTimeout(retry, 10000);
    return () => clearTimeout(t);
  }, [failed, retry]);

  useEffect(() => {
    const sub = ScrimDepth?.addListener?.("onMogeProgress", (ev) => {
      webRef.current?.injectJavaScript(
        `window.__scrimMogeProgress && window.__scrimMogeProgress(${JSON.stringify(ev || {})}); true;`
      );
    });
    return () => sub?.remove?.();
  }, []);

  const onMessage = useCallback(async (e) => {
    let msg;
    try { msg = JSON.parse(e.nativeEvent.data); }
    catch { return; }
    if (!msg || msg.id == null) return;
    const resolve = (reply) => {
      webRef.current?.injectJavaScript(
        `window.__scrimNativeResolve && window.__scrimNativeResolve(${JSON.stringify(reply)}); true;`
      );
    };

    if (msg.type === "captureDepthShot") {
      try {
        if (!ScrimDepth) throw new Error("LiDAR capture needs an app update.");
        const shot = await ScrimDepth.captureDepthShot();
        resolve({ id: msg.id, ok: true, ...shot });
      } catch (err) {
        resolve({ id: msg.id, ok: false, error: String(err?.message || err) });
      }
    }

    if (msg.type === "startLiveDepth") {
      try {
        if (!ScrimDepth) throw new Error("Live LiDAR needs an app update.");
        await ScrimDepth.startLive();
        resolve({ id: msg.id, ok: true });
      } catch (err) {
        resolve({ id: msg.id, ok: false, error: String(err?.message || err) });
      }
    }

    if (msg.type === "stopLiveDepth") {
      try {
        ScrimDepth?.stopLive();
        resolve({ id: msg.id, ok: true });
      } catch (err) {
        resolve({ id: msg.id, ok: false, error: String(err?.message || err) });
      }
    }

    if (msg.type === "mogeStatus") {
      try {
        const status = ScrimDepth?.mogeStatus?.() || { ok: false, supported: false };
        resolve({ id: msg.id, ok: true, ...status });
      } catch (err) {
        resolve({ id: msg.id, ok: false, error: String(err?.message || err) });
      }
    }

    if (msg.type === "prepareMoge") {
      try {
        if (!ScrimDepth?.prepareMoge) throw new Error("HD normals need an app update.");
        const status = await ScrimDepth.prepareMoge();
        resolve({ id: msg.id, ok: true, ...status });
      } catch (err) {
        resolve({ id: msg.id, ok: false, error: String(err?.message || err) });
      }
    }

    if (msg.type === "estimateMoge") {
      try {
        if (!ScrimDepth?.estimateMoge) throw new Error("HD normals need an app update.");
        const photo = msg.payload?.photo;
        if (!photo) throw new Error("No photo to read.");
        const maps = await ScrimDepth.estimateMoge(photo);
        resolve({ id: msg.id, ok: true, ...maps });
      } catch (err) {
        resolve({ id: msg.id, ok: false, error: String(err?.message || err) });
      }
    }

    if (msg.type === "lockFrameRelight") {
      try {
        if (!ScrimDepth?.lockFrameRelight) throw new Error("Lock Frame needs an app update.");
        const maps = await ScrimDepth.lockFrameRelight();
        resolve({ id: msg.id, ok: true, ...maps });
      } catch (err) {
        resolve({ id: msg.id, ok: false, error: String(err?.message || err) });
      }
    }

    if (msg.type === "latestLiveFrame") {
      try {
        const frame = await ScrimDepth.latestFrame();
        resolve({ id: msg.id, ok: true, frame });
      } catch (err) {
        resolve({ id: msg.id, ok: false, error: String(err?.message || err) });
      }
    }

    if (msg.type === "meterShow") {
      try {
        if (!ScrimMeter) throw new Error("The light meter needs an app update.");
        const reading = await ScrimMeter.meterShow();
        resolve({ id: msg.id, ok: true, ...reading });
      } catch (err) {
        resolve({ id: msg.id, ok: false, error: String(err?.message || err) });
      }
    }

    if (msg.type === "arSunShow") {
      try {
        if (!ScrimArSun) throw new Error("The AR sun view needs an app update.");
        await ScrimArSun.show(msg.payload || {});
        resolve({ id: msg.id, ok: true });
      } catch (err) {
        resolve({ id: msg.id, ok: false, error: String(err?.message || err) });
      }
    }

    if (msg.type === "roomScan") {
      try {
        if (!ScrimRoomPlan) throw new Error("Room capture needs an app update.");
        const room = await ScrimRoomPlan.capture();
        resolve({ id: msg.id, ok: true, room });
      } catch (err) {
        resolve({ id: msg.id, ok: false, error: String(err?.message || err) });
      }
    }

    if (msg.type === "captureScan") {
      try {
        if (!ScrimScan) throw new Error("Room scanning needs an app update.");
        const scan = await ScrimScan.captureScan();
        const CHUNK = 1.5 * 1024 * 1024;
        let offset = 0;
        let seq = 0;
        for (;;) {
          const b64 = await ScrimScan.readScanChunk(scan.path, offset, CHUNK);
          if (!b64) break;
          webRef.current?.injectJavaScript(
            `window.__scrimScanChunk && window.__scrimScanChunk(${JSON.stringify({ id: msg.id, seq, b64 })}); true;`
          );
          offset += CHUNK;
          seq += 1;
        }
        resolve({ id: msg.id, ok: true, points: scan.points, bytes: scan.bytes, chunks: seq });
      } catch (err) {
        resolve({ id: msg.id, ok: false, error: String(err?.message || err) });
      }
    }
  }, []);

  return (
    <SafeAreaView style={styles.root} edges={["top", "left", "right"]}>
      <StatusBar style="light" backgroundColor={PAPER} />
      <WebView
        ref={webRef}
        source={{ uri: APP_URL }}
        style={styles.web}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction={false}
        mediaCapturePermissionGrantType="grant"
        geolocationEnabled
        allowsBackForwardNavigationGestures
        bounces={false}
        setSupportMultipleWindows={false}
        onShouldStartLoadWithRequest={routeRequest}
        onError={() => setFailed(true)}
        onHttpError={(e) => { if (e.nativeEvent.statusCode >= 500) setFailed(true); }}
        onLoadEnd={() => setLoading(false)}
        injectedJavaScriptBeforeContentLoaded={`window.__SCRIM_NATIVE__ = { platform: "ios", shell: 1, depth: ${DEPTH_SUPPORTED ? 1 : 0}, moge: ${MOGE_SUPPORTED ? 1 : 0}, scan: ${SCAN_SUPPORTED ? 1 : 0}, meter: ${ScrimMeter ? 1 : 0}, arsun: ${ARSUN_SUPPORTED ? 1 : 0}, room: ${ROOM_SUPPORTED ? 1 : 0} }; true;`}
        onMessage={onMessage}
      />
      {failed && (
        <View style={styles.fallback}>
          <Text style={styles.title}>Scrim</Text>
          <Text style={styles.body}>
            Waking up the set — the server naps after a quiet spell and can
            take up to a minute to answer. Retrying on its own; sit tight.
          </Text>
          <Pressable style={styles.btn} onPress={retry}>
            <Text style={styles.btnLabel}>TRY NOW</Text>
          </Pressable>
        </View>
      )}
      {loading && !failed && (
        <View style={styles.loader} pointerEvents="none">
          <ActivityIndicator color={OCHRE} size="large" />
          <Text style={styles.loaderLabel}>READING THE LIGHT</Text>
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: PAPER },
  web: { flex: 1, backgroundColor: PAPER },
  loader: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: PAPER,
  },
  loaderLabel: { marginTop: 14, color: MUTED, fontSize: 11, letterSpacing: 2.2 },
  fallback: {
    ...StyleSheet.absoluteFillObject,
    alignItems: "flex-start",
    justifyContent: "center",
    paddingHorizontal: 32,
    backgroundColor: PAPER,
  },
  title: { fontSize: 34, fontWeight: "600", color: INK, marginBottom: 12 },
  body: { fontSize: 15, lineHeight: 22, color: MUTED, marginBottom: 24 },
  btn: { borderWidth: 1.5, borderColor: INK, borderRadius: 999, paddingVertical: 10, paddingHorizontal: 22 },
  btnLabel: { color: INK, fontSize: 12, letterSpacing: 1.6, fontWeight: "600" },
});
