package com.matrixstreams.player;

import android.app.ActivityManager;
import android.content.Context;
import android.media.MediaCodecList;
import android.os.Build;
import android.util.Log;
import android.graphics.Color;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;

import androidx.annotation.NonNull;
import androidx.annotation.OptIn;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.VideoSize;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.HttpDataSource;
import androidx.media3.exoplayer.DefaultLoadControl;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.mediacodec.MediaCodecInfo;
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector;
import androidx.media3.exoplayer.mediacodec.MediaCodecUtil;

import com.getcapacitor.JSObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/**
 * Multi-screen: up to four live channels at once, each in its own box. Each box is an ExoPlayer
 * drawing on a TextureView, laid over the app (like the preview box) at the rectangle the page gives.
 * Only one box is heard at a time. These players are separate from the main player, which the app
 * stops while multi-screen is open.
 */
@OptIn(markerClass = UnstableApi.class)
class MultiScreen {
    static final int SLOTS = 4;

    private static class Slot {
        ExoPlayer player;
        FrameLayout box;
        TextureView texture;
        View shutter;
        String url;
        Map<String, String> headers;
        boolean hls, triedOther;
        int reconnects;
        int videoW, videoH;
        float pixelRatio = 1f;
        int[] rect;
    }

    private final OrbitPlayerPlugin plugin;
    private final Context ctx;
    private final FrameLayout root;
    private final Slot[] slots = new Slot[SLOTS];
    private final Handler main = new Handler(Looper.getMainLooper());
    private int heard = -1;
    private boolean visible = true;

    MultiScreen(OrbitPlayerPlugin plugin, ViewGroup content) {
        this.plugin = plugin;
        this.ctx = content.getContext();
        root = new FrameLayout(ctx);
        root.setBackgroundColor(Color.TRANSPARENT);
        root.setClickable(false);
        root.setFocusable(false);
        root.setZ(10f);
        root.setVisibility(View.GONE);
        content.addView(root, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        root.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
            if (r - l != or - ol || b - t != ob - ot) for (int i = 0; i < SLOTS; i++) layout(i);
        });
    }

    private static final String TAG = "OrbitMulti";

    /**
     * Video decoders for the boxes: hardware only when the device has a hardware decoder for the
     * format. A box falling back to a software decoder takes the whole processor of a TV stick, which
     * is what made the app crawl and close; without one it fails with "can't decode another stream".
     */
    private static final MediaCodecSelector HARDWARE_FIRST = (mime, secure, tunneling) -> {
        List<MediaCodecInfo> all = MediaCodecSelector.DEFAULT.getDecoderInfos(mime, secure, tunneling);
        if (!mime.startsWith("video/")) return all;
        List<MediaCodecInfo> hw = new ArrayList<>();
        for (MediaCodecInfo c : all) if (!c.softwareOnly) hw.add(c);
        return hw.isEmpty() ? all : hw;
    };

    /**
     * How many boxes this device can play smoothly: by its memory (a 1 GB Fire TV Stick manages two,
     * 1.5 GB three, 2 GB and up four) and by how many H.264 hardware decoders it can run at once.
     */
    static int capacity(Context ctx) {
        int cap = 4;
        try {
            ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
            ActivityManager.MemoryInfo mi = new ActivityManager.MemoryInfo();
            am.getMemoryInfo(mi);
            long mb = mi.totalMem / (1024 * 1024);
            if (am.isLowRamDevice() || mb < 1300) cap = 2;
            else if (mb < 1800) cap = 3;
        } catch (Exception ignored) {}
        try {
            for (android.media.MediaCodecInfo info : new MediaCodecList(MediaCodecList.REGULAR_CODECS).getCodecInfos()) {
                if (info.isEncoder()) continue;
                boolean sw = Build.VERSION.SDK_INT >= 29 ? info.isSoftwareOnly() : info.getName().startsWith("OMX.google.") || info.getName().startsWith("c2.android.");
                if (sw) continue;
                for (String t : info.getSupportedTypes()) {
                    if (!"video/avc".equalsIgnoreCase(t)) continue;
                    int n = info.getCapabilitiesForType(t).getMaxSupportedInstances();
                    if (n > 0 && n < cap) cap = Math.max(1, n);
                }
            }
        } catch (Exception ignored) {}
        return cap;
    }

    private Slot slot(int i) {
        Slot s = slots[i];
        if (s != null) return s;
        s = new Slot();
        s.box = new FrameLayout(ctx);
        s.box.setBackgroundColor(Color.BLACK);
        s.box.setClipChildren(true);
        s.texture = new TextureView(ctx);
        s.box.addView(s.texture, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER));
        s.shutter = new View(ctx);
        s.shutter.setBackgroundColor(Color.BLACK);
        s.box.addView(s.shutter, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        s.box.setVisibility(View.GONE);
        root.addView(s.box, new FrameLayout.LayoutParams(1, 1));

        DefaultRenderersFactory renderers = new DefaultRenderersFactory(ctx)
                .setMediaCodecSelector(HARDWARE_FIRST)
                .setEnableDecoderFallback(false)
                .setExtensionRendererMode(DefaultRenderersFactory.EXTENSION_RENDERER_MODE_OFF);
        // Small buffers, capped in bytes too: several streams at once on a TV stick's memory.
        DefaultLoadControl load = new DefaultLoadControl.Builder()
                .setBufferDurationsMs(4000, 10000, 1000, 2000)
                .setTargetBufferBytes(6 * 1024 * 1024)
                .setPrioritizeTimeOverSizeThresholds(false)
                .build();
        ExoPlayer p = new ExoPlayer.Builder(ctx, renderers).setLoadControl(load).setReleaseTimeoutMs(300).build();
        // No audio focus: with it, each player would pause the others when it starts.
        p.setAudioAttributes(new AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), false);
        p.setVideoTextureView(s.texture);
        p.setTrackSelectionParameters(p.getTrackSelectionParameters().buildUpon()
                .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
                // Only the box being heard decodes its sound.
                .setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, i != heard)
                // A box is at most half the screen: no need to decode more than 1080p.
                .setMaxVideoSize(1920, 1080)
                .build());
        p.setVolume(i == heard ? 1f : 0f);
        final Slot slot = s;
        final int index = i;
        p.addListener(new Player.Listener() {
            @Override
            public void onPlaybackStateChanged(int state) {
                if (state == Player.STATE_READY) slot.reconnects = 0;
                Log.d(TAG, "slot " + index + " state " + state);
                emit(index, state == Player.STATE_READY ? "playing" : state == Player.STATE_BUFFERING ? "buffering" : state == Player.STATE_ENDED ? "ended" : "idle", null);
            }

            @Override
            public void onRenderedFirstFrame() {
                slot.shutter.setVisibility(View.GONE);
            }

            @Override
            public void onVideoSizeChanged(@NonNull VideoSize size) {
                slot.videoW = size.width;
                slot.videoH = size.height;
                slot.pixelRatio = size.pixelWidthHeightRatio > 0 ? size.pixelWidthHeightRatio : 1f;
                layout(index);
            }

            @Override
            public void onPlayerError(@NonNull PlaybackException e) {
                onError(index, e);
            }
        });
        s.player = p;
        slots[i] = s;
        return s;
    }

    void load(int i, String url, Map<String, String> headers, int[] rect) {
        if (i < 0 || i >= SLOTS) return;
        Slot s = slot(i);
        s.url = url;
        s.headers = headers;
        s.hls = OrbitPlayerPlugin.isHlsUrl(url);
        s.triedOther = false;
        s.reconnects = 0;
        s.rect = rect;
        s.videoW = s.videoH = 0;
        s.shutter.setVisibility(View.VISIBLE);
        root.setVisibility(visible ? View.VISIBLE : View.INVISIBLE);
        layout(i);
        prepare(s);
        emit(i, "loading", null);
    }

    private void prepare(Slot s) {
        s.player.setMediaSource(OrbitPlayerPlugin.buildSource(s.url, s.headers, true, s.hls));
        s.player.prepare();
        s.player.setPlayWhenReady(true);
    }

    private void onError(int i, PlaybackException e) {
        Log.w(TAG, "slot " + i + " error " + e.getErrorCodeName(), e);
        Slot s = slots[i];
        if (s == null || s.url == null) return;
        int code = e.errorCode;
        if (code == PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW) {
            s.player.seekToDefaultPosition();
            s.player.prepare();
            return;
        }
        if (!s.triedOther && (code == PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED
                || code == PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED
                || code == PlaybackException.ERROR_CODE_PARSING_MANIFEST_MALFORMED)) {
            s.triedOther = true;
            s.hls = !s.hls;
            prepare(s);
            return;
        }
        Integer http = null;
        if (e.getCause() instanceof HttpDataSource.InvalidResponseCodeException) {
            http = ((HttpDataSource.InvalidResponseCodeException) e.getCause()).responseCode;
        }
        boolean network = code == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED
                || code == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT
                || code == PlaybackException.ERROR_CODE_IO_UNSPECIFIED
                || (http != null && http >= 500);
        if (network && s.reconnects < 3) {
            s.reconnects++;
            final String url = s.url;
            main.postDelayed(() -> { if (url.equals(s.url)) prepare(s); }, 1500L * s.reconnects);
            return;
        }
        String msg;
        if (http != null && (http == 401 || http == 403 || http == 458 || http == 509)) {
            msg = "The provider refused this stream. Your account may not allow this many screens at once.";
        } else if (http != null) {
            msg = http == 404 ? "This channel is not available (404)." : "The server returned an error (" + http + ").";
        } else if (code >= 4000 && code < 5000) {
            msg = "This device can't decode another stream. Try fewer screens.";
        } else if (code >= 2000 && code < 3000) {
            msg = "Could not connect to the stream.";
        } else {
            msg = "The stream could not be played.";
        }
        emit(i, "error", msg);
    }

    void setRect(int i, int[] rect) {
        if (i < 0 || i >= SLOTS || slots[i] == null) return;
        slots[i].rect = rect;
        layout(i);
    }

    void setAudio(int i) {
        if (i == heard) return;
        heard = i;
        for (int k = 0; k < SLOTS; k++) {
            Slot s = slots[k];
            if (s == null) continue;
            boolean on = k == i;
            s.player.setVolume(on ? 1f : 0f);
            if (s.player.getTrackSelectionParameters().disabledTrackTypes.contains(C.TRACK_TYPE_AUDIO) == on) {
                s.player.setTrackSelectionParameters(s.player.getTrackSelectionParameters().buildUpon().setTrackTypeDisabled(C.TRACK_TYPE_AUDIO, !on).build());
            }
        }
    }

    void stop(int i) {
        if (i < 0 || i >= SLOTS) return;
        Slot s = slots[i];
        if (s == null) return;
        s.url = null;
        s.player.stop();
        s.player.release();
        root.removeView(s.box);
        slots[i] = null;
        boolean any = false;
        for (Slot x : slots) any |= x != null;
        if (!any) root.setVisibility(View.GONE);
    }

    void stopAll() {
        for (int i = 0; i < SLOTS; i++) stop(i);
        root.setVisibility(View.GONE);
    }

    void setVisible(boolean v) {
        visible = v;
        boolean any = false;
        for (Slot x : slots) any |= x != null;
        if (any) root.setVisibility(v ? View.VISIBLE : View.INVISIBLE);
    }

    void pauseAll() {
        for (Slot s : slots) if (s != null) s.player.setPlayWhenReady(false);
    }

    void resumeAll() {
        for (Slot s : slots) if (s != null && s.url != null) {
            if (s.player.getPlaybackState() == Player.STATE_IDLE) prepare(s);
            else s.player.seekToDefaultPosition();
            s.player.setPlayWhenReady(true);
        }
    }

    /** Places a box at its rectangle, with the picture filling it (cropping a little if the shapes differ). */
    private void layout(int i) {
        Slot s = slots[i];
        if (s == null) return;
        if (s.rect == null || s.rect[2] <= 0 || s.rect[3] <= 0) { Log.w(TAG, "slot " + i + " has no box"); s.box.setVisibility(View.GONE); return; }
        int[] wvLoc = new int[2], rLoc = new int[2];
        plugin.getBridge().getWebView().getLocationInWindow(wvLoc);
        root.getLocationInWindow(rLoc);
        int fw = s.rect[2], fh = s.rect[3];
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(fw, fh);
        lp.leftMargin = s.rect[0] + wvLoc[0] - rLoc[0];
        lp.topMargin = s.rect[1] + wvLoc[1] - rLoc[1];
        lp.gravity = Gravity.TOP | Gravity.START;
        s.box.setLayoutParams(lp);
        float va = s.videoW > 0 && s.videoH > 0 ? s.videoW * s.pixelRatio / s.videoH : 16f / 9f;
        float ba = (float) fw / fh;
        int sw, sh;
        if (ba > va) { sw = fw; sh = Math.round(fw / va); } else { sh = fh; sw = Math.round(fh * va); }
        s.texture.setLayoutParams(new FrameLayout.LayoutParams(sw, sh, Gravity.CENTER));
        s.box.setVisibility(View.VISIBLE);
        Log.d(TAG, "slot " + i + " box " + lp.leftMargin + "," + lp.topMargin + " " + fw + "x" + fh);
    }

    private void emit(int i, String state, String message) {
        JSObject o = new JSObject();
        o.put("slot", i);
        o.put("state", state);
        if (message != null) o.put("message", message);
        plugin.emit("multiState", o);
    }
}
