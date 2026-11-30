package com.matrixstreams.player;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import com.getcapacitor.JSObject;
import com.wireguard.android.backend.GoBackend;
import com.wireguard.android.backend.Statistics;
import com.wireguard.android.backend.Tunnel;
import com.wireguard.config.Config;
import com.wireguard.crypto.Key;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The app's own VPN: a WireGuard tunnel (wireguard-go, userspace) that carries only this app's
 * traffic, so the rest of the TV keeps its normal connection.
 *
 * States reported to the page: off, connecting, connected, unreachable (no answer from the server
 * when connecting), lost (the server stopped answering while connected), error.
 * When the server can't be reached the tunnel is taken down again, so the app falls back to the
 * normal connection instead of losing the stream; the page tries again later.
 */
class MatrixVpn {
    private static final String TAG = "OrbitVpn";
    /** How long to wait for the server's first answer. */
    private static final long CONNECT_WAIT_MS = 9000;
    /** How often to check the server is still answering while connected. */
    private static final long CHECK_EVERY_MS = 45000;

    interface Listener { void onState(JSObject state); }

    private final GoBackend backend;
    private final String pkg;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Listener listener;
    private final Tunnel tunnel = new Tunnel() {
        @Override public String getName() { return "matrix"; }
        @Override public void onStateChange(State newState) { Log.d(TAG, "tunnel " + newState); }
    };

    private volatile String state = "off";
    private volatile String error = "";
    private volatile String address = "";
    private long lastTx = -1, lastRx = -1;
    private int silentChecks = 0;
    private final Runnable check = this::checkAlive;

    MatrixVpn(Context ctx, Listener listener) {
        this.backend = new GoBackend(ctx.getApplicationContext());
        this.pkg = ctx.getPackageName();
        this.listener = listener;
    }

    /** Connects with a wg-quick style config. Runs in the background; `done` gets the outcome. */
    void up(String configText, Listener done) {
        worker.execute(() -> {
            main.removeCallbacks(check);
            set("connecting", "");
            try {
                // Only this app's traffic goes through the tunnel.
                String text = configText.replaceAll("(?im)^\\s*(Included|Excluded)Applications\\s*=.*$", "");
                text = text.replaceFirst("(?i)\\[Interface\\]", "[Interface]\nIncludedApplications = " + pkg);
                Config cfg = Config.parse(new ByteArrayInputStream(text.getBytes(StandardCharsets.UTF_8)));
                address = cfg.getInterface().getAddresses().isEmpty() ? "" : cfg.getInterface().getAddresses().iterator().next().toString();
                backend.setState(tunnel, Tunnel.State.DOWN, null);
                backend.setState(tunnel, Tunnel.State.UP, cfg);
                // Wait for the server to answer (a completed handshake).
                long until = System.currentTimeMillis() + CONNECT_WAIT_MS;
                boolean ok = false;
                while (System.currentTimeMillis() < until) {
                    Thread.sleep(500);
                    if (handshakeAgeMs() >= 0) { ok = true; break; }
                }
                if (!ok) {
                    backend.setState(tunnel, Tunnel.State.DOWN, null);
                    set("unreachable", "The VPN server didn't answer.");
                } else {
                    lastTx = lastRx = -1;
                    silentChecks = 0;
                    set("connected", "");
                    main.postDelayed(check, CHECK_EVERY_MS);
                }
            } catch (Exception e) {
                Log.w(TAG, "up failed", e);
                try { backend.setState(tunnel, Tunnel.State.DOWN, null); } catch (Exception ignored) {}
                set("error", e.getMessage() != null ? e.getMessage() : e.toString());
            }
            done.onState(info());
        });
    }

    void down(Listener done) {
        worker.execute(() -> {
            main.removeCallbacks(check);
            try { backend.setState(tunnel, Tunnel.State.DOWN, null); } catch (Exception e) { Log.w(TAG, "down failed", e); }
            set("off", "");
            if (done != null) done.onState(info());
        });
    }

    JSObject info() {
        JSObject o = new JSObject();
        o.put("state", state);
        o.put("error", error);
        o.put("address", address);
        try {
            Statistics s = backend.getStatistics(tunnel);
            o.put("rx", s.totalRx());
            o.put("tx", s.totalTx());
            o.put("handshakeAgeMs", handshakeAgeMs());
        } catch (Exception ignored) {}
        return o;
    }

    /** Milliseconds since the last handshake with the server, or -1 if none yet. */
    private long handshakeAgeMs() {
        try {
            Statistics s = backend.getStatistics(tunnel);
            long latest = 0;
            for (Key k : s.peers()) {
                Statistics.PeerStats p = s.peer(k);
                if (p != null && p.latestHandshakeEpochMillis() > latest) latest = p.latestHandshakeEpochMillis();
            }
            return latest > 0 ? System.currentTimeMillis() - latest : -1;
        } catch (Exception e) {
            return -1;
        }
    }

    /**
     * Still answering? While the app sends data (a stream playing) the server must send some back;
     * if it sends nothing for two checks in a row, or no handshake for over 4 minutes while we send,
     * the server is gone: take the tunnel down so the app uses the normal connection.
     */
    private void checkAlive() {
        worker.execute(() -> {
            if (!"connected".equals(state)) return;
            try {
                Statistics s = backend.getStatistics(tunnel);
                long tx = s.totalTx(), rx = s.totalRx();
                boolean sending = lastTx >= 0 && tx - lastTx > 20000;
                boolean answered = lastRx < 0 || rx > lastRx;
                lastTx = tx; lastRx = rx;
                long age = handshakeAgeMs();
                if (sending && (!answered || age > 240000)) silentChecks++;
                else silentChecks = 0;
                if (silentChecks >= 2) {
                    Log.w(TAG, "server stopped answering; falling back to the normal connection");
                    backend.setState(tunnel, Tunnel.State.DOWN, null);
                    set("lost", "The VPN server stopped answering.");
                    return;
                }
            } catch (Exception e) {
                Log.w(TAG, "check failed", e);
            }
            main.postDelayed(check, CHECK_EVERY_MS);
        });
    }

    private void set(String s, String err) {
        state = s;
        error = err == null ? "" : err;
        Log.d(TAG, "state " + s + (error.isEmpty() ? "" : " (" + error + ")"));
        listener.onState(info());
    }
}
