package com.matrixstreams.player;

import android.graphics.Color;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.util.Log;
import android.view.SurfaceView;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;
import android.widget.FrameLayout;

import androidx.activity.OnBackPressedCallback;
import androidx.annotation.NonNull;
import androidx.annotation.OptIn;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.PlaybackParameters;
import androidx.media3.common.Player;
import androidx.media3.common.TrackSelectionOverride;
import androidx.media3.common.TrackSelectionParameters;
import androidx.media3.common.Tracks;
import androidx.media3.common.VideoSize;
import androidx.media3.common.text.CueGroup;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.hls.DefaultHlsExtractorFactory;
import androidx.media3.exoplayer.hls.HlsMediaSource;
import androidx.media3.exoplayer.source.MediaSource;
import androidx.media3.exoplayer.source.ProgressiveMediaSource;
import androidx.media3.extractor.DefaultExtractorsFactory;
import androidx.media3.extractor.ts.DefaultTsPayloadReaderFactory;
import androidx.media3.ui.CaptionStyleCompat;
import androidx.media3.ui.SubtitleView;

import androidx.activity.result.ActivityResult;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedReader;
import java.io.File;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import java.io.InputStreamReader;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Collections;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.GZIPInputStream;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Orbit's video engine on Android, Android TV and Fire TV.
 *
 * ExoPlayer draws onto a SurfaceView placed behind the WebView; the WebView is made transparent so
 * the web UI (controls, menus, subtitles) sits on top of the picture. The surface can fill the screen
 * or sit in a rectangle (the Live TV preview box).
 *
 * The plugin also forwards remote keys the WebView never receives (Back, Menu, media, channel and
 * colour keys) to the web layer as "key" events.
 */
@OptIn(markerClass = UnstableApi.class)
@CapacitorPlugin(name = "OrbitPlayer")
public class OrbitPlayerPlugin extends Plugin {

    static OrbitPlayerPlugin instance;

    private final Handler main = new Handler(Looper.getMainLooper());
    private ExoPlayer player;
    private FrameLayout container;
    private FrameLayout frame;
    private SurfaceView surface;
    /**
     * The picture in the small preview box. Some Fire TV models only show a SurfaceView that fills the
     * screen (a smaller one stays black), so the preview uses a TextureView, which is drawn like any
     * other view. Full screen keeps the SurfaceView (cheaper, and needed for HDR).
     */
    private TextureView texture;
    private boolean onTexture;
    /** Subtitles that come with the stream, drawn natively over the picture (handles image subtitles too). */
    private SubtitleView subtitles;
    /**
     * A black cover over the picture until the new video's first frame is drawn. Without it, the last
     * frame of whatever played before stays on the surface while the next video loads.
     */
    private View shutter;
    private float subtitleScale = 1f;
    private boolean subtitleBackground = true;
    private boolean subtitleRaised = false;

    private String url;
    private Map<String, String> headers = new HashMap<>();
    private boolean live;
    private boolean forceHls;
    private boolean triedOtherContainer;
    private int reconnects;
    private int[] rect; // x, y, w, h in WebView pixels; null = full screen
    private String aspect = "fit";
    private float zoom = 1f;
    private int videoW, videoH;
    private float pixelRatio = 1f;
    private Tracks lastTracks = Tracks.EMPTY;

    private final Runnable ticker = new Runnable() {
        @Override
        public void run() {
            if (player == null) return;
            JSObject t = new JSObject();
            long dur = player.getDuration();
            t.put("position", Math.max(0, player.getCurrentPosition()) / 1000.0);
            t.put("duration", dur == C.TIME_UNSET ? 0 : dur / 1000.0);
            t.put("buffered", player.getBufferedPosition() / 1000.0);
            t.put("live", player.isCurrentMediaItemLive());
            t.put("seekable", player.isCurrentMediaItemSeekable() && dur != C.TIME_UNSET && dur > 0);
            notifyListeners("time", t);
            // Full screen needs a smooth seek bar; the preview box only needs the odd update.
            main.postDelayed(this, rect == null ? 250 : 1000);
        }
    };

    @Override
    public void load() {
        instance = this;
        getActivity().runOnUiThread(() -> {
            WebView wv = getBridge().getWebView();
            wv.setBackgroundColor(Color.TRANSPARENT);
            View parent = (View) wv.getParent();
            if (parent != null) parent.setBackgroundColor(Color.TRANSPARENT);

            ViewGroup content = getActivity().findViewById(android.R.id.content);
            container = new FrameLayout(getContext());
            container.setBackgroundColor(Color.BLACK);
            container.setVisibility(View.GONE);
            content.addView(container, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

            frame = new FrameLayout(getContext());
            frame.setClipChildren(true);
            container.addView(frame, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

            surface = new SurfaceView(getContext());
            frame.addView(surface, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER));
            texture = new TextureView(getContext());
            texture.setVisibility(View.GONE);
            frame.addView(texture, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER));

            shutter = new View(getContext());
            shutter.setBackgroundColor(Color.BLACK);
            container.addView(shutter, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

            subtitles = new SubtitleView(getContext());
            container.addView(subtitles, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            styleSubtitles();
            container.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> { if (r - l != or - ol || b - t != ob - ot) layoutVideo(); });

            // Phone back gestures arrive here rather than as key events.
            getActivity().getOnBackPressedDispatcher().addCallback(getActivity(), new OnBackPressedCallback(true) {
                @Override
                public void handleOnBackPressed() {
                    if (hasListeners("key")) {
                        sendKey("BACK", "down", 0);
                        sendKey("BACK", "up", 0);
                    } else {
                        getActivity().finish();
                    }
                }
            });
        });
    }

    /* ------------------------------ remote keys ------------------------------ */

    /** Key codes the web layer handles itself but the WebView would swallow or never receive. */
    static boolean isForwarded(int code) {
        switch (code) {
            case KeyEvent.KEYCODE_BACK:
            case KeyEvent.KEYCODE_MENU:
            case KeyEvent.KEYCODE_INFO:
            case KeyEvent.KEYCODE_GUIDE:
            case KeyEvent.KEYCODE_SETTINGS:
            case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE:
            case KeyEvent.KEYCODE_MEDIA_PLAY:
            case KeyEvent.KEYCODE_MEDIA_PAUSE:
            case KeyEvent.KEYCODE_MEDIA_STOP:
            case KeyEvent.KEYCODE_MEDIA_FAST_FORWARD:
            case KeyEvent.KEYCODE_MEDIA_REWIND:
            case KeyEvent.KEYCODE_MEDIA_NEXT:
            case KeyEvent.KEYCODE_MEDIA_PREVIOUS:
            case KeyEvent.KEYCODE_MEDIA_SKIP_FORWARD:
            case KeyEvent.KEYCODE_MEDIA_SKIP_BACKWARD:
            case KeyEvent.KEYCODE_MEDIA_STEP_FORWARD:
            case KeyEvent.KEYCODE_MEDIA_STEP_BACKWARD:
            case KeyEvent.KEYCODE_MEDIA_AUDIO_TRACK:
            case KeyEvent.KEYCODE_CHANNEL_UP:
            case KeyEvent.KEYCODE_CHANNEL_DOWN:
            case KeyEvent.KEYCODE_PAGE_UP:
            case KeyEvent.KEYCODE_PAGE_DOWN:
            case KeyEvent.KEYCODE_PROG_RED:
            case KeyEvent.KEYCODE_PROG_GREEN:
            case KeyEvent.KEYCODE_PROG_YELLOW:
            case KeyEvent.KEYCODE_PROG_BLUE:
            case KeyEvent.KEYCODE_CAPTIONS:
            case KeyEvent.KEYCODE_TV_ZOOM_MODE:
            case KeyEvent.KEYCODE_BOOKMARK:
            case KeyEvent.KEYCODE_SEARCH:
            case KeyEvent.KEYCODE_LAST_CHANNEL:
                return true;
            default:
                return false;
        }
    }

    /** Called by MainActivity. Returns true if the key was handed to the web layer. */
    boolean onKey(KeyEvent e) {
        if (!isForwarded(e.getKeyCode()) || !hasListeners("key")) return false;
        String name = KeyEvent.keyCodeToString(e.getKeyCode()).replace("KEYCODE_", "");
        if (e.getAction() == KeyEvent.ACTION_DOWN) sendKey(name, "down", e.getRepeatCount());
        else if (e.getAction() == KeyEvent.ACTION_UP) sendKey(name, "up", 0);
        return true;
    }

    private void sendKey(String key, String action, int repeat) {
        JSObject o = new JSObject();
        o.put("key", key);
        o.put("action", action);
        o.put("repeat", repeat);
        notifyListeners("key", o);
    }

    /* ------------------------------ downloads ------------------------------ */

    private final ExecutorService downloads = Executors.newFixedThreadPool(2);

    /**
     * Downloads a URL into the app's cache and returns the file path. Big playlists (Xtream film and
     * series lists can be tens of megabytes) are read by the WebView straight from that file, instead of
     * being parsed natively and copied across the bridge, which can stall a Fire TV Stick for minutes.
     */
    /** Opens a GET request, following redirects (including http <-> https, which HttpURLConnection will not). */
    private static HttpURLConnection openUrl(String u, JSObject hs, int timeout) throws Exception {
        URL target = new URL(u);
        int redirects = 0;
        while (true) {
            HttpURLConnection c = (HttpURLConnection) target.openConnection();
            c.setConnectTimeout(20000);
            c.setReadTimeout(timeout);
            c.setInstanceFollowRedirects(false);
            c.setRequestProperty("User-Agent", "VLC/3.0.21 LibVLC/3.0.21");
            c.setRequestProperty("Accept-Encoding", "gzip");
            if (hs != null) {
                Iterator<String> keys = hs.keys();
                while (keys.hasNext()) { String k = keys.next(); c.setRequestProperty(k, hs.getString(k)); }
            }
            int code = c.getResponseCode();
            if (code >= 300 && code < 400 && c.getHeaderField("Location") != null && redirects++ < 5) {
                target = new URL(target, c.getHeaderField("Location"));
                c.disconnect();
                continue;
            }
            return c;
        }
    }

    private void emitProgress(String id, long bytes, long total, int items) {
        JSObject p = new JSObject();
        p.put("id", id);
        p.put("bytes", bytes);
        p.put("total", total);
        p.put("items", items);
        notifyListeners("progress", p);
    }

    /**
     * Downloads a URL into the app's cache and returns the file path. Big playlists (Xtream film and
     * series lists can be tens of megabytes) are read by the WebView straight from that file, instead of
     * being parsed natively and copied across the bridge, which can stall a Fire TV Stick for minutes.
     * With `progressId`, "progress" events report how much has arrived.
     */
    @PluginMethod
    public void download(PluginCall call) {
        String u = call.getString("url");
        String name = call.getString("name", "download");
        String progressId = call.getString("progressId");
        JSObject hs = call.getObject("headers", new JSObject());
        int timeout = call.getInt("timeoutMs", 60000);
        if (u == null) { call.reject("No address"); return; }
        downloads.execute(() -> {
            HttpURLConnection c = null;
            try {
                c = openUrl(u, hs, timeout);
                int status = c.getResponseCode();
                long total = c.getContentLengthLong();
                File out = new File(getContext().getCacheDir(), "orbit-" + name.replaceAll("[^A-Za-z0-9_-]", "_"));
                InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
                boolean gz = "gzip".equalsIgnoreCase(c.getContentEncoding());
                if (in != null && gz) in = new GZIPInputStream(in);
                if (gz) total = -1; // Content-Length is the packed size
                long size = 0, lastTick = 0;
                try (OutputStream os = new FileOutputStream(out)) {
                    if (in != null) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) > 0) {
                            os.write(buf, 0, n);
                            size += n;
                            long now = System.currentTimeMillis();
                            if (progressId != null && now - lastTick > 250) { lastTick = now; emitProgress(progressId, size, total, 0); }
                        }
                        in.close();
                    }
                }
                if (progressId != null) emitProgress(progressId, size, size, 0);
                JSObject r = new JSObject();
                r.put("status", status);
                r.put("path", out.getAbsolutePath());
                r.put("size", size);
                r.put("contentType", c.getContentType());
                call.resolve(r);
            } catch (Exception e) {
                call.reject(e.getClass().getSimpleName() + ": " + e.getMessage());
            } finally {
                if (c != null) c.disconnect();
            }
        });
    }

    /* ------------------------------ TV guide ------------------------------ */

    private final ExecutorService guideBuilds = Executors.newSingleThreadExecutor();
    private final ExecutorService guideQueries = Executors.newSingleThreadExecutor();

    private static Set<String> stringSet(JSArray a) {
        Set<String> out = new HashSet<>();
        if (a == null) return out;
        for (int i = 0; i < a.length(); i++) { String v = a.optString(i, null); if (v != null) out.add(v); }
        return out;
    }

    /** Reads XMLTV guides into the guide database (see GuideStore). Reports "progress" with id "guide". */
    @PluginMethod
    public void guideBuild(PluginCall call) {
        JSArray urlsA = call.getArray("urls", new JSArray());
        List<String> urls = new ArrayList<>();
        for (int i = 0; i < urlsA.length(); i++) { String v = urlsA.optString(i, null); if (v != null) urls.add(v); }
        Set<String> ids = stringSet(call.getArray("ids"));
        Set<String> names = stringSet(call.getArray("names"));
        long offset = (long) (call.getDouble("offsetHours", 0.0) * 3600000L);
        long from = call.getLong("from", System.currentTimeMillis() - 86400000L);
        long to = call.getLong("to", System.currentTimeMillis() + 4 * 86400000L);
        int maxDesc = call.getInt("maxDesc", 400);
        guideBuilds.execute(() -> {
            try {
                final List<HttpURLConnection> open = new ArrayList<>();
                GuideStore.Result r = GuideStore.build(getContext(), urls, ids, names, offset, from, to, maxDesc,
                        url -> {
                            HttpURLConnection c = openUrl(url, null, 180000);
                            open.add(c);
                            int st = c.getResponseCode();
                            if (st >= 400) throw new java.io.IOException("HTTP " + st + " from " + c.getURL().getHost());
                            InputStream in = c.getInputStream();
                            boolean gz = "gzip".equalsIgnoreCase(c.getContentEncoding());
                            long len = c.getContentLengthLong();
                            return new GuideStore.Opened(gz ? new GZIPInputStream(in, 1 << 16) : in, gz ? -1 : len);
                        },
                        (bytes, total, programmes, file, files) -> {
                            JSObject p = new JSObject();
                            p.put("id", "guide");
                            p.put("bytes", bytes);
                            p.put("total", total);
                            p.put("items", programmes);
                            p.put("file", file);
                            p.put("files", files);
                            notifyListeners("progress", p);
                        });
                for (HttpURLConnection c : open) c.disconnect();
                JSObject o = new JSObject();
                o.put("programmes", r.programmes);
                o.put("channels", r.channels);
                o.put("errors", new JSArray(r.errors));
                o.put("indexPath", GuideStore.indexFile(getContext()).getAbsolutePath());
                call.resolve(o);
            } catch (Exception e) {
                call.reject(e.getClass().getSimpleName() + ": " + e.getMessage());
            }
        });
    }

    /** The saved guide, if there is one: { exists, indexPath }. */
    @PluginMethod
    public void guideInfo(PluginCall call) {
        JSObject o = new JSObject();
        o.put("exists", GuideStore.exists(getContext()));
        o.put("indexPath", GuideStore.indexFile(getContext()).getAbsolutePath());
        call.resolve(o);
    }

    /** Guide search: { json: '[[channel, start, stop, title, desc, sub, ep, cat, img, rating], …]' }. */
    @PluginMethod
    public void guideSearch(PluginCall call) {
        String q = call.getString("q", "");
        long from = call.getLong("from", 0L);
        int limit = call.getInt("limit", 60);
        guideQueries.execute(() -> {
            try {
                JSObject o = new JSObject();
                o.put("json", GuideStore.search(getContext(), q, from, limit));
                call.resolve(o);
            } catch (Exception e) {
                call.reject(e.getClass().getSimpleName() + ": " + e.getMessage());
            }
        });
    }

    /** Programmes for some guide ids: { json: '{"id": [[start, stop, title, desc], …]}' }. */
    @PluginMethod
    public void guideQuery(PluginCall call) {
        JSArray a = call.getArray("ids", new JSArray());
        List<String> ids = new ArrayList<>();
        for (int i = 0; i < a.length(); i++) { String v = a.optString(i, null); if (v != null) ids.add(v); }
        long from = call.getLong("from", 0L);
        long to = call.getLong("to", Long.MAX_VALUE);
        guideQueries.execute(() -> {
            try {
                JSObject o = new JSObject();
                o.put("json", GuideStore.query(getContext(), ids, from, to));
                call.resolve(o);
            } catch (Exception e) {
                call.reject(e.getClass().getSimpleName() + ": " + e.getMessage());
            }
        });
    }

    /* ------------------------------ phone pairing ------------------------------ */
    // While the "add a playlist" screen is open, the TV serves one small page on the home network.
    // The QR code points a phone at it; the viewer types their provider details on the phone, and they
    // arrive here as a "pairing" event. The address contains a random token, the server answers nothing
    // else, it only accepts a few small requests, and it stops as soon as the screen closes.

    private ServerSocket pairServer;
    private String pairToken;
    private String pairPage = "";

    @PluginMethod
    public void startPairing(PluginCall call) {
        String page = call.getString("page", "");
        stopPairingServer();
        try {
            String ip = lanAddress();
            if (ip == null) { call.reject("This device is not connected to a network."); return; }
            byte[] rnd = new byte[9];
            new SecureRandom().nextBytes(rnd);
            StringBuilder tok = new StringBuilder();
            for (byte b : rnd) tok.append(String.format(Locale.ROOT, "%02x", b));
            pairToken = tok.toString();
            pairPage = page;
            ServerSocket server = new ServerSocket(0, 8);
            pairServer = server;
            Thread t = new Thread(() -> serve(server), "orbit-pairing");
            t.setDaemon(true);
            t.start();
            JSObject r = new JSObject();
            r.put("url", "http://" + ip + ":" + server.getLocalPort() + "/" + pairToken);
            call.resolve(r);
        } catch (Exception e) {
            call.reject("Could not start: " + e.getMessage());
        }
    }

    @PluginMethod
    public void stopPairing(PluginCall call) {
        stopPairingServer();
        call.resolve();
    }

    private void stopPairingServer() {
        if (pairServer != null) { try { pairServer.close(); } catch (Exception ignored) {} }
        pairServer = null;
        pairToken = null;
    }

    /**
     * The TV's address on the home network, for the QR code. Asks Android for the Wi-Fi or Ethernet
     * connection itself, so a VPN (tun), Wi-Fi Direct / screen mirroring (p2p, 192.168.49.x) or mobile
     * data address is never chosen: a phone on the home Wi-Fi can't reach those.
     */
    private String lanAddress() throws Exception {
        try {
            ConnectivityManager cm = (ConnectivityManager) getContext().getSystemService(android.content.Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                for (Network n : cm.getAllNetworks()) {
                    NetworkCapabilities caps = cm.getNetworkCapabilities(n);
                    if (caps == null || caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue;
                    if (!caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) && !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) continue;
                    LinkProperties lp = cm.getLinkProperties(n);
                    if (lp == null) continue;
                    for (LinkAddress la : lp.getLinkAddresses()) {
                        InetAddress a = la.getAddress();
                        if (a instanceof Inet4Address && !a.isLoopbackAddress() && !a.isLinkLocalAddress()) return a.getHostAddress();
                    }
                }
            }
        } catch (Exception ignored) {
            // Fall back to the interface list below.
        }
        // Fallback: a private address on a Wi-Fi or Ethernet interface, skipping VPN, mirroring and mobile ones.
        String fallback = null;
        for (NetworkInterface nif : Collections.list(NetworkInterface.getNetworkInterfaces())) {
            if (!nif.isUp() || nif.isLoopback() || nif.isVirtual() || nif.isPointToPoint()) continue;
            String name = nif.getName().toLowerCase(Locale.ROOT);
            if (name.startsWith("tun") || name.startsWith("ppp") || name.startsWith("p2p") || name.startsWith("rmnet") || name.startsWith("dummy")) continue;
            boolean preferred = name.startsWith("wlan") || name.startsWith("eth");
            for (InetAddress a : Collections.list(nif.getInetAddresses())) {
                if (!(a instanceof Inet4Address) || a.isLoopbackAddress() || !a.isSiteLocalAddress()) continue;
                if (preferred) return a.getHostAddress();
                if (fallback == null) fallback = a.getHostAddress();
            }
        }
        return fallback;
    }
    /** Each phone connection is handled on its own thread, so idle ones can't hold up the real request. */
    private final ExecutorService pairPool = Executors.newFixedThreadPool(6);
    private void serve(ServerSocket server) {
        int handled = 0;
        while (!server.isClosed() && handled++ < 500) {
            try {
                Socket sock = server.accept();
                pairPool.execute(() -> handle(sock));
            } catch (Exception e) {
                if (server.isClosed()) return;
            }
        }
    }
    /**
     * One phone connection. Phone browsers open extra connections in advance and may never send on
     * them; those are dropped after a few seconds without delaying anyone else.
     */
    private void handle(Socket sock) {
        try (Socket s = sock) {
            s.setSoTimeout(5000);
            BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8));
            String line = in.readLine();
            if (line == null) return;
            String[] req = line.split(" ");
            int length = 0;
            for (String h; (h = in.readLine()) != null && !h.isEmpty(); ) {
                if (h.toLowerCase(Locale.ROOT).startsWith("content-length:")) length = Integer.parseInt(h.substring(15).trim());
            }
            String path = req.length > 1 ? req[1].split("\\?")[0] : "";
            String token = pairToken;
            boolean ok = token != null && path.equals("/" + token);
            OutputStream out = s.getOutputStream();
            if (!ok) { respond(out, 404, "text/plain", "Not found"); return; }
            if ("POST".equals(req[0]) && length > 0 && length < 16384) {
                char[] body = new char[length];
                int read = 0;
                while (read < length) { int n = in.read(body, read, length - read); if (n < 0) break; read += n; }
                JSObject fields = new JSObject();
                for (String pair : new String(body, 0, read).split("&")) {
                    int eq = pair.indexOf('=');
                    if (eq <= 0) continue;
                    String k = URLDecoder.decode(pair.substring(0, eq), "UTF-8");
                    String v = URLDecoder.decode(pair.substring(eq + 1), "UTF-8");
                    if (k.length() <= 20 && v.length() <= 4000) fields.put(k, v);
                }
                notifyListeners("pairing", fields);
                respond(out, 200, "text/html; charset=utf-8", pairPage.replace("<!--STATE-->", "sent"));
            } else {
                respond(out, 200, "text/html; charset=utf-8", pairPage.replace("<!--STATE-->", "form"));
            }
        } catch (Exception ignored) {
            // A dropped, idle or slow connection: nothing to do.
        }
    }
    private static void respond(OutputStream out, int code, String type, String body) throws Exception {
        byte[] b = body.getBytes(StandardCharsets.UTF_8);
        String head = "HTTP/1.1 " + code + (code == 200 ? " OK" : " Not Found") + "\r\nContent-Type: " + type
                + "\r\nContent-Length: " + b.length + "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.UTF_8));
        out.write(b);
        out.flush();
    }

    /** This app's version, so it can tell whether a newer build has been published. */
    @PluginMethod
    public void appInfo(PluginCall call) {
        try {
            PackageInfo pi = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            JSObject r = new JSObject();
            r.put("versionName", pi.versionName);
            r.put("versionCode", android.os.Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : (long) pi.versionCode);
            call.resolve(r);
        } catch (Exception e) {
            call.reject(e.getMessage());
        }
    }

    /**
     * Hands a downloaded update (an APK in the app's cache) to Android's installer. The first time,
     * Android needs this app to be allowed to install apps: then its settings page is opened instead
     * (where it exists) and `needsPermission` is returned, so the app can explain what to switch on.
     */
    @PluginMethod
    public void installUpdate(PluginCall call) {
        String path = call.getString("path");
        if (path == null) { call.reject("No file"); return; }
        android.content.Context ctx = getContext();
        JSObject r = new JSObject();
        try {
            if (android.os.Build.VERSION.SDK_INT >= 26 && !ctx.getPackageManager().canRequestPackageInstalls()) {
                boolean opened = false;
                try {
                    Intent s = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + ctx.getPackageName()));
                    s.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    ctx.startActivity(s);
                    opened = true;
                } catch (Exception ignored) {
                    // Some TVs have no such page; the app explains where the setting is instead.
                }
                r.put("needsPermission", true);
                r.put("settingsOpened", opened);
                call.resolve(r);
                return;
            }
            File f = new File(path);
            Uri uri = FileProvider.getUriForFile(ctx, ctx.getPackageName() + ".fileprovider", f);
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(uri, "application/vnd.android.package-archive");
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
            r.put("started", true);
            call.resolve(r);
        } catch (Exception e) {
            call.reject(e.getClass().getSimpleName() + ": " + e.getMessage());
        }
    }

    @PluginMethod
    public void exitApp(PluginCall call) {
        call.resolve();
        main.post(() -> getActivity().finish());
    }

    /* ------------------------------ playback ------------------------------ */

    private ExoPlayer ensurePlayer() {
        if (player != null) return player;
        DefaultRenderersFactory renderers = new DefaultRenderersFactory(getContext())
                .setEnableDecoderFallback(true)
                .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_OFF);
        DefaultLoadControl load = new DefaultLoadControl.Builder()
                .setBufferDurationsMs(15000, 50000, 1500, 3000)
                .build();
        player = new ExoPlayer.Builder(getContext(), renderers).setLoadControl(load).build();
        player.setAudioAttributes(new AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), true);
        onTexture = rect != null;
        if (onTexture) { texture.setVisibility(View.VISIBLE); surface.setVisibility(View.GONE); player.setVideoTextureView(texture); }
        else player.setVideoSurfaceView(surface);
        // Embedded subtitles are off until the viewer picks a track.
        player.setTrackSelectionParameters(player.getTrackSelectionParameters().buildUpon()
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                .setPreferredAudioLanguage(Locale.getDefault().getLanguage())
                .build());
        player.addListener(new Player.Listener() {
            @Override
            public void onPlaybackStateChanged(int state) {
                if (state == Player.STATE_READY) reconnects = 0;
                emitState();
            }

            @Override
            public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
                emitState();
            }

            @Override
            public void onRenderedFirstFrame() {
                if (shutter != null) shutter.setVisibility(View.GONE);
            }

            @Override
            public void onVideoSizeChanged(@NonNull VideoSize size) {
                videoW = size.width;
                videoH = size.height;
                pixelRatio = size.pixelWidthHeightRatio > 0 ? size.pixelWidthHeightRatio : 1f;
                layoutVideo();
                JSObject o = new JSObject();
                o.put("width", size.width);
                o.put("height", size.height);
                notifyListeners("videoSize", o);
            }

            @Override
            public void onTracksChanged(@NonNull Tracks tracks) {
                lastTracks = tracks;
                emitTracks();
            }

            @Override
            public void onCues(@NonNull CueGroup cueGroup) {
                if (subtitles != null) subtitles.setCues(cueGroup.cues);
            }

            @Override
            public void onPlayerError(@NonNull PlaybackException e) {
                handleError(e);
            }
        });
        return player;
    }

    @PluginMethod
    public void load(PluginCall call) {
        String u = call.getString("url");
        if (u == null || u.isEmpty()) { call.reject("No stream address"); return; }
        boolean isLive = Boolean.TRUE.equals(call.getBoolean("live", false));
        double start = call.getDouble("startPosition", 0.0);
        Map<String, String> h = new HashMap<>();
        JSObject hs = call.getObject("headers", new JSObject());
        Iterator<String> keys = hs.keys();
        while (keys.hasNext()) { String k = keys.next(); h.put(k, hs.getString(k)); }
        JSObject r = call.getObject("rect", null);
        main.post(() -> {
            url = u;
            headers = h;
            live = isLive;
            forceHls = isHlsUrl(u);
            triedOtherContainer = false;
            reconnects = 0;
            rect = rectFrom(r);
            shutter.setVisibility(View.VISIBLE);
            container.setVisibility(View.VISIBLE);
            layoutVideo();
            prepare(start);
            call.resolve();
        });
    }

    static boolean isHlsUrl(String u) {
        String path = Uri.parse(u).getPath();
        return (path != null && path.toLowerCase(Locale.ROOT).endsWith(".m3u8")) || u.toLowerCase(Locale.ROOT).contains("m3u8");
    }

    /** The media source for a stream: HLS, or anything else (MPEG-TS, MP4, MKV…) read progressively. */
    static MediaSource buildSource(String url, Map<String, String> headers, boolean live, boolean hls) {
        String ua = headers.containsKey("User-Agent") ? headers.get("User-Agent") : "VLC/3.0.21 LibVLC/3.0.21";
        Map<String, String> extra = new HashMap<>(headers);
        extra.remove("User-Agent");
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
                .setUserAgent(ua)
                .setAllowCrossProtocolRedirects(true)
                .setConnectTimeoutMs(15000)
                .setReadTimeoutMs(30000)
                .setDefaultRequestProperties(extra);
        // IPTV MPEG-TS often starts mid-GOP or has no IDR flags; these flags make it start reliably.
        int tsFlags = DefaultTsPayloadReaderFactory.FLAG_ALLOW_NON_IDR_KEYFRAMES | DefaultTsPayloadReaderFactory.FLAG_DETECT_ACCESS_UNITS;
        MediaItem item = new MediaItem.Builder().setUri(url).setLiveConfiguration(new MediaItem.LiveConfiguration.Builder().setTargetOffsetMs(live ? 8000 : C.TIME_UNSET).build()).build();
        if (hls) {
            return new HlsMediaSource.Factory(http)
                    .setExtractorFactory(new DefaultHlsExtractorFactory(tsFlags, true))
                    .setAllowChunklessPreparation(true)
                    .createMediaSource(item);
        }
        // Live subtitles: DVB subtitles and CEA-608 captions are picked up by the default TS reader.
        DefaultExtractorsFactory ex = new DefaultExtractorsFactory()
                .setTsExtractorFlags(tsFlags)
                .setConstantBitrateSeekingEnabled(true);
        return new ProgressiveMediaSource.Factory(http, ex).createMediaSource(item);
    }

    private void prepare(double startSec) {
        ExoPlayer p = ensurePlayer();
        MediaSource source = buildSource(url, headers, live, forceHls);
        p.setMediaSource(source, startSec > 0 ? (long) (startSec * 1000) : C.TIME_UNSET);
        p.setPlaybackParameters(PlaybackParameters.DEFAULT);
        p.prepare();
        p.setPlayWhenReady(true);
        main.removeCallbacks(ticker);
        main.post(ticker);
    }

    private void handleError(PlaybackException e) {
        int code = e.errorCode;
        // Live HLS fell behind its window: jump back to the live edge.
        if (code == PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW && player != null) {
            player.seekToDefaultPosition();
            player.prepare();
            return;
        }
        // An address without an extension may be HLS (or not): try the other container once.
        if (!triedOtherContainer && (code == PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED
                || code == PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED
                || code == PlaybackException.ERROR_CODE_PARSING_MANIFEST_MALFORMED)) {
            triedOtherContainer = true;
            forceHls = !forceHls;
            prepare(0);
            return;
        }
        Integer http = null;
        Throwable cause = e.getCause();
        if (cause instanceof HttpDataSource.InvalidResponseCodeException) {
            http = ((HttpDataSource.InvalidResponseCodeException) cause).responseCode;
        }
        // Providers drop live connections now and then: reconnect a few times before giving up.
        boolean network = code == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED
                || code == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT
                || code == PlaybackException.ERROR_CODE_IO_UNSPECIFIED
                || (http != null && http >= 500);
        if (live && network && reconnects < 3) {
            reconnects++;
            main.postDelayed(() -> { if (player != null && url != null) prepare(0); }, 1500L * reconnects);
            return;
        }
        String msg;
        if (http != null) {
            msg = http == 401 || http == 403 ? "The provider refused this stream (" + http + "). Your account may be in use on another device or expired."
                    : http == 404 ? "This channel or video is not available from the provider (404)."
                    : "The server returned an error (" + http + ").";
        } else if (code >= 4000 && code < 5000) {
            msg = "This device cannot decode this stream.";
        } else if (code >= 3000 && code < 4000) {
            msg = "The stream format is not supported.";
        } else if (code >= 2000 && code < 3000) {
            msg = "Could not connect to the stream.";
        } else {
            msg = "The stream could not be played.";
        }
        JSObject o = new JSObject();
        o.put("message", msg);
        o.put("code", e.getErrorCodeName());
        if (http != null) o.put("http", http);
        notifyListeners("error", o);
    }

    private void emitState() {
        if (player == null) return;
        String s;
        switch (player.getPlaybackState()) {
            case Player.STATE_BUFFERING: s = "buffering"; break;
            case Player.STATE_READY: s = "ready"; break;
            case Player.STATE_ENDED: s = "ended"; break;
            default: s = "idle";
        }
        JSObject o = new JSObject();
        o.put("state", s);
        o.put("playing", player.getPlayWhenReady());
        notifyListeners("state", o);
    }

    private void emitTracks() {
        JSArray arr = new JSArray();
        List<Tracks.Group> groups = lastTracks.getGroups();
        int audioN = 0, textN = 0;
        for (int g = 0; g < groups.size(); g++) {
            Tracks.Group group = groups.get(g);
            int type = group.getType();
            if (type != C.TRACK_TYPE_AUDIO && type != C.TRACK_TYPE_TEXT) continue;
            for (int t = 0; t < group.length; t++) {
                if (!group.isTrackSupported(t)) continue;
                Format f = group.getTrackFormat(t);
                boolean audio = type == C.TRACK_TYPE_AUDIO;
                String lang = f.language == null || "und".equals(f.language) ? "" : f.language;
                String label = f.label != null ? f.label
                        : !lang.isEmpty() ? new Locale(lang).getDisplayLanguage()
                        : (audio ? "Audio " + (++audioN) : "Subtitles " + (++textN));
                if (audio && f.channelCount > 0) label += f.channelCount >= 6 ? " · 5.1" : f.channelCount == 2 ? " · Stereo" : "";
                JSObject o = new JSObject();
                o.put("id", g + ":" + t);
                o.put("type", audio ? "audio" : "text");
                o.put("label", label);
                o.put("language", lang);
                o.put("selected", group.isTrackSelected(t));
                if (f.codecs != null) o.put("codec", f.codecs);
                arr.put(o);
            }
        }
        JSObject out = new JSObject();
        out.put("tracks", arr);
        notifyListeners("tracks", out);
    }

    @PluginMethod
    public void selectTrack(PluginCall call) {
        String type = call.getString("type", "audio");
        String id = call.getString("id");
        main.post(() -> {
            if (player == null) { call.resolve(); return; }
            int trackType = "text".equals(type) ? C.TRACK_TYPE_TEXT : C.TRACK_TYPE_AUDIO;
            TrackSelectionParameters.Builder b = player.getTrackSelectionParameters().buildUpon();
            if (id == null) {
                b.setTrackTypeDisabled(trackType, true).clearOverridesOfType(trackType);
            } else {
                String[] parts = id.split(":");
                int g = Integer.parseInt(parts[0]), t = Integer.parseInt(parts[1]);
                List<Tracks.Group> groups = lastTracks.getGroups();
                if (g < groups.size()) {
                    b.setTrackTypeDisabled(trackType, false)
                            .setOverrideForType(new TrackSelectionOverride(groups.get(g).getMediaTrackGroup(), t));
                }
            }
            player.setTrackSelectionParameters(b.build());
            call.resolve();
        });
    }

    @PluginMethod
    public void play(PluginCall call) {
        main.post(() -> {
            if (player != null) {
                if (player.getPlaybackState() == Player.STATE_ENDED) player.seekTo(0);
                if (player.getPlaybackState() == Player.STATE_IDLE && url != null) prepare(0);
                player.setPlayWhenReady(true);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void pause(PluginCall call) {
        main.post(() -> { if (player != null) player.setPlayWhenReady(false); call.resolve(); });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        main.post(() -> {
            main.removeCallbacks(ticker);
            if (player != null) { player.stop(); player.clearMediaItems(); }
            if (subtitles != null) subtitles.setCues(java.util.Collections.emptyList());
            url = null;
            videoW = videoH = 0;
            if (shutter != null) shutter.setVisibility(View.VISIBLE);
            if (container != null) container.setVisibility(View.GONE);
            call.resolve();
        });
    }

    @PluginMethod
    public void seekTo(PluginCall call) {
        double pos = call.getDouble("position", 0.0);
        main.post(() -> { if (player != null) player.seekTo((long) (pos * 1000)); call.resolve(); });
    }

    @PluginMethod
    public void setSpeed(PluginCall call) {
        float s = call.getFloat("speed", 1f);
        main.post(() -> { if (player != null) player.setPlaybackParameters(new PlaybackParameters(s)); call.resolve(); });
    }

    @PluginMethod
    public void setMuted(PluginCall call) {
        boolean m = Boolean.TRUE.equals(call.getBoolean("muted", false));
        main.post(() -> { if (player != null) player.setVolume(m ? 0f : 1f); call.resolve(); });
    }

    @PluginMethod
    public void setRect(PluginCall call) {
        JSObject r = call.getObject("rect", null);
        main.post(() -> { rect = rectFrom(r); layoutVideo(); applyOnTop(); call.resolve(); });
    }

    /**
     * Preview box: draw the video above the WebView instead of through a see-through hole in it. Some
     * Fire TV WebViews don't keep the page transparent while the menus show, so a picture behind
     * them stays hidden; on top it always shows. The app turns this off while a menu or dialog is
     * open over the box. Full screen always draws behind (the controls go on top of the picture).
     */
    @PluginMethod
    public void setOnTop(PluginCall call) {
        boolean on = Boolean.TRUE.equals(call.getBoolean("onTop", false));
        main.post(() -> { videoOnTop = on; applyOnTop(); call.resolve(); });
    }
    private boolean videoOnTop;
    private String lastLayoutInfo = "";

    /** What the player knows about where it drew the picture, for Stream info. */
    @PluginMethod
    public void diagnostics(PluginCall call) {
        main.post(() -> {
            JSObject o = new JSObject();
            o.put("rect", lastRectInfo);
            o.put("layout", lastLayoutInfo);
            o.put("device", android.os.Build.MANUFACTURER + " " + android.os.Build.MODEL + " Android " + android.os.Build.VERSION.RELEASE);
            o.put("state", player == null ? "no player" : player.getPlaybackState() + (player.isPlaying() ? " playing" : ""));
            o.put("video", player == null || player.getVideoFormat() == null ? "none" : player.getVideoFormat().width + "x" + player.getVideoFormat().height + " " + player.getVideoFormat().sampleMimeType);
            call.resolve(o);
        });
    }
    private void applyOnTop() {
        if (container == null) return;
        boolean top = videoOnTop && rect != null;
        container.setZ(top ? 10f : 0f);
        container.setTranslationZ(0f);
        // On top the container itself must be see-through: only the picture in the box shows.
        container.setBackgroundColor(top ? Color.TRANSPARENT : Color.BLACK);
        container.setClickable(false);
        container.setFocusable(false);
    }

    @PluginMethod
    public void setAspect(PluginCall call) {
        String mode = call.getString("mode", "fit");
        float z = call.getFloat("zoom", 1f);
        main.post(() -> { aspect = mode; zoom = z; layoutVideo(); call.resolve(); });
    }

    @PluginMethod
    public void setSubtitleStyle(PluginCall call) {
        float scale = call.getFloat("scale", 1f);
        boolean bg = Boolean.TRUE.equals(call.getBoolean("background", true));
        boolean raised = Boolean.TRUE.equals(call.getBoolean("raised", false));
        main.post(() -> { subtitleScale = scale; subtitleBackground = bg; subtitleRaised = raised; styleSubtitles(); call.resolve(); });
    }

    private void styleSubtitles() {
        if (subtitles == null) return;
        subtitles.setApplyEmbeddedStyles(true);
        subtitles.setApplyEmbeddedFontSizes(false);
        subtitles.setFractionalTextSize(SubtitleView.DEFAULT_TEXT_SIZE_FRACTION * 1.15f * subtitleScale);
        subtitles.setStyle(new CaptionStyleCompat(Color.WHITE, subtitleBackground ? 0xB3000000 : Color.TRANSPARENT, Color.TRANSPARENT,
                subtitleBackground ? CaptionStyleCompat.EDGE_TYPE_NONE : CaptionStyleCompat.EDGE_TYPE_OUTLINE, Color.BLACK, null));
        // Move up while the player controls are showing, so they don't cover the words.
        subtitles.setBottomPaddingFraction(subtitleRaised ? 0.3f : SubtitleView.DEFAULT_BOTTOM_PADDING_FRACTION);
    }

    /* ------------------------------ layout ------------------------------ */

    /**
     * The preview box in WebView pixels. The page sends the box and its own size in CSS pixels; the
     * scale is the WebView's real width over the page width, which is right whatever pixel ratio the
     * WebView claims.
     */
    int[] rectFrom(JSObject r) {
        if (r == null || !r.has("width")) return null;
        WebView wv = getBridge().getWebView();
        double vw = r.optDouble("vw", 0), vh = r.optDouble("vh", 0);
        double sx, sy;
        if (vw > 0 && vh > 0 && wv.getWidth() > 0 && wv.getHeight() > 0) { sx = wv.getWidth() / vw; sy = wv.getHeight() / vh; }
        else { sx = sy = r.optDouble("dpr", 1); }
        lastRectInfo = String.format(java.util.Locale.ROOT, "css %.0f,%.0f %.0fx%.0f page %.0fx%.0f dpr %.2f webview %dx%d scale %.3f",
                r.optDouble("x"), r.optDouble("y"), r.optDouble("width"), r.optDouble("height"), vw, vh, r.optDouble("dpr", 0), wv.getWidth(), wv.getHeight(), sx);
        return new int[] { (int) Math.round(r.optDouble("x") * sx), (int) Math.round(r.optDouble("y") * sy),
                (int) Math.round(r.optDouble("width") * sx), (int) Math.round(r.optDouble("height") * sy) };
    }
    /** For the player's diagnostics panel. */
    private String lastRectInfo = "";

    /** Places the frame (full screen or the preview rect) and sizes the surface for the aspect mode. */
    private void layoutVideo() {
        if (container == null || frame == null) return;
        int cw = container.getWidth(), ch = container.getHeight();
        if (cw == 0 || ch == 0) { container.post(this::layoutVideo); return; }

        // The rect is relative to the WebView, which may not start at the top of the window.
        int[] wvLoc = new int[2], cLoc = new int[2];
        getBridge().getWebView().getLocationInWindow(wvLoc);
        container.getLocationInWindow(cLoc);
        int fx = 0, fy = 0, fw = cw, fh = ch;
        if (rect != null) {
            fx = rect[0] + wvLoc[0] - cLoc[0];
            fy = rect[1] + wvLoc[1] - cLoc[1];
            fw = Math.max(1, rect[2]);
            fh = Math.max(1, rect[3]);
        }
        FrameLayout.LayoutParams flp = new FrameLayout.LayoutParams(fw, fh);
        flp.leftMargin = fx;
        flp.topMargin = fy;
        flp.gravity = Gravity.TOP | Gravity.START;
        frame.setLayoutParams(flp);
        FrameLayout.LayoutParams shp = new FrameLayout.LayoutParams(fw, fh);
        shp.leftMargin = fx;
        shp.topMargin = fy;
        shp.gravity = Gravity.TOP | Gravity.START;
        shutter.setLayoutParams(shp);
        lastLayoutInfo = "frame " + fx + "," + fy + " " + fw + "x" + fh + " in " + cw + "x" + ch + (onTexture ? " texture" : " surface") + (container.getZ() > 0 ? " on top" : " behind");
        Log.d("OrbitPlayer", "layout rect=" + (rect == null ? "full" : rect[0] + "," + rect[1] + " " + rect[2] + "x" + rect[3])
                + " frame=" + fx + "," + fy + " " + fw + "x" + fh + " container=" + cw + "x" + ch + " webview@" + wvLoc[0] + "," + wvLoc[1]);
        // Subtitles cover the same area as the picture, and are hidden in the small preview box.
        FrameLayout.LayoutParams slp = new FrameLayout.LayoutParams(fw, fh);
        slp.leftMargin = fx;
        slp.topMargin = fy;
        slp.gravity = Gravity.TOP | Gravity.START;
        subtitles.setLayoutParams(slp);
        subtitles.setVisibility(rect != null ? View.GONE : View.VISIBLE);

        // In the preview box the picture always fills the whole box (cropping a little if the shapes
        // differ), so no gap shows round it; the box is black underneath in case the picture is still
        // starting. The chosen picture mode and zoom only apply full screen.
        frame.setBackgroundColor(rect != null ? Color.BLACK : Color.TRANSPARENT);
        String mode = rect != null ? "fill" : aspect;
        float z = rect != null ? 1f : zoom;
        float videoAspect = videoW > 0 && videoH > 0 ? videoW * pixelRatio / videoH : 16f / 9f;
        float boxAspect = (float) fw / fh;
        int sw, sh;
        switch (mode) {
            case "stretch":
                sw = fw; sh = fh; break;
            case "16:9":
            case "4:3": {
                float a = "16:9".equals(mode) ? 16f / 9f : 4f / 3f;
                if (boxAspect > a) { sh = fh; sw = Math.round(fh * a); } else { sw = fw; sh = Math.round(fw / a); }
                break;
            }
            case "fill":
                if (boxAspect > videoAspect) { sw = fw; sh = Math.round(fw / videoAspect); } else { sh = fh; sw = Math.round(fh * videoAspect); }
                break;
            default: // fit
                if (boxAspect > videoAspect) { sh = fh; sw = Math.round(fh * videoAspect); } else { sw = fw; sh = Math.round(fw / videoAspect); }
        }
        sw = Math.round(sw * z);
        sh = Math.round(sh * z);
        surface.setLayoutParams(new FrameLayout.LayoutParams(sw, sh, Gravity.CENTER));
        texture.setLayoutParams(new FrameLayout.LayoutParams(sw, sh, Gravity.CENTER));
        // Preview box: TextureView. Full screen: SurfaceView. The stream keeps playing across the switch.
        boolean wantTexture = rect != null;
        if (player != null && wantTexture != onTexture) {
            onTexture = wantTexture;
            if (wantTexture) {
                texture.setVisibility(View.VISIBLE);
                player.setVideoTextureView(texture);
                surface.setVisibility(View.GONE);
            } else {
                surface.setVisibility(View.VISIBLE);
                player.setVideoSurfaceView(surface);
                texture.setVisibility(View.GONE);
            }
        }
    }

    /* ------------------------------ VPN ------------------------------ */

    private MatrixVpn vpn;

    private MatrixVpn vpn() {
        if (vpn == null) vpn = new MatrixVpn(getContext(), state -> notifyListeners("vpnState", state));
        return vpn;
    }

    /** Asks the viewer once for permission to set up a VPN (Android's own prompt). */
    @PluginMethod
    public void vpnPrepare(PluginCall call) {
        android.content.Intent intent = android.net.VpnService.prepare(getContext());
        if (intent == null) {
            JSObject o = new JSObject();
            o.put("granted", true);
            call.resolve(o);
            return;
        }
        startActivityForResult(call, intent, "vpnPrepared");
    }

    @ActivityCallback
    private void vpnPrepared(PluginCall call, ActivityResult result) {
        if (call == null) return;
        JSObject o = new JSObject();
        o.put("granted", result.getResultCode() == android.app.Activity.RESULT_OK);
        call.resolve(o);
    }

    @PluginMethod
    public void vpnUp(PluginCall call) {
        String cfg = call.getString("config");
        if (cfg == null || cfg.trim().isEmpty()) { call.reject("No VPN settings"); return; }
        if (android.net.VpnService.prepare(getContext()) != null) {
            JSObject o = new JSObject();
            o.put("state", "denied");
            call.resolve(o);
            return;
        }
        vpn().up(cfg, call::resolve);
    }

    @PluginMethod
    public void vpnDown(PluginCall call) {
        if (vpn == null) { JSObject o = new JSObject(); o.put("state", "off"); call.resolve(o); return; }
        vpn.down(call::resolve);
    }

    @PluginMethod
    public void vpnStatus(PluginCall call) {
        if (vpn == null) { JSObject o = new JSObject(); o.put("state", "off"); call.resolve(o); return; }
        call.resolve(vpn.info());
    }

    /* ------------------------------ multi-screen ------------------------------ */

    private MultiScreen multi;

    private MultiScreen multi() {
        if (multi == null) multi = new MultiScreen(this, getActivity().findViewById(android.R.id.content));
        return multi;
    }

    /** For MultiScreen, which can't call the protected notifyListeners itself. */
    void emit(String event, JSObject data) { notifyListeners(event, data); }

    /** How many screens this device can play at once. */
    @PluginMethod
    public void multiInfo(PluginCall call) {
        JSObject o = new JSObject();
        o.put("capacity", MultiScreen.capacity(getContext()));
        call.resolve(o);
    }

    @PluginMethod
    public void multiLoad(PluginCall call) {
        int slot = call.getInt("slot", 0);
        String u = call.getString("url");
        if (u == null || u.isEmpty()) { call.reject("No stream address"); return; }
        Map<String, String> h = new HashMap<>();
        JSObject hs = call.getObject("headers", new JSObject());
        Iterator<String> keys = hs.keys();
        while (keys.hasNext()) { String k = keys.next(); h.put(k, hs.getString(k)); }
        JSObject r = call.getObject("rect", null);
        main.post(() -> { multi().load(slot, u, h, rectFrom(r)); call.resolve(); });
    }

    @PluginMethod
    public void multiRect(PluginCall call) {
        int slot = call.getInt("slot", 0);
        JSObject r = call.getObject("rect", null);
        main.post(() -> { multi().setRect(slot, rectFrom(r)); call.resolve(); });
    }

    /** Which screen is heard (-1: none). */
    @PluginMethod
    public void multiAudio(PluginCall call) {
        int slot = call.getInt("slot", -1);
        main.post(() -> { multi().setAudio(slot); call.resolve(); });
    }

    /** Stops one screen, or all of them without a slot. */
    @PluginMethod
    public void multiStop(PluginCall call) {
        Integer slot = call.getInt("slot");
        main.post(() -> {
            if (multi != null) { if (slot == null) multi.stopAll(); else multi.stop(slot); }
            call.resolve();
        });
    }

    /** Hides the pictures (sound carries on) while a menu covers them. */
    @PluginMethod
    public void multiVisible(PluginCall call) {
        boolean v = Boolean.TRUE.equals(call.getBoolean("visible", true));
        main.post(() -> { if (multi != null) multi.setVisible(v); call.resolve(); });
    }

    /* ------------------------------ lifecycle ------------------------------ */

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        if (player != null) player.setPlayWhenReady(false);
        if (multi != null) multi.pauseAll();
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (multi != null) multi.resumeAll();
    }

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        main.removeCallbacks(ticker);
        downloads.shutdownNow();
        stopPairingServer();
        if (player != null) { player.release(); player = null; }
        if (multi != null) { multi.stopAll(); multi = null; }
        if (instance == this) instance = null;
    }
}
