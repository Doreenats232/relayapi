package app.relay.assistant;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.AlarmManager;
import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.PackageInfo;
import android.content.pm.ResolveInfo;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.Manifest;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.AlarmClock;
import android.provider.ContactsContract;
import android.provider.Settings;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;

import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;

public class MainActivity extends Activity {
    private static final int INK = Color.parseColor("#0C0D14");
    private WebView web;
    private LinearLayout splash;
    private TextView splashText;
    private Button retry, change;
    private SharedPreferences sp;
    private String base = "";
    private String pendingCode = null;
    private int bootId = 0;
    private TextToSpeech tts;
    private boolean ttsReady = false;
    private SpeechRecognizer rec;
    private boolean lockOn = false, unlocked = false, authing = false;
    private long pausedAt = 0;
    private boolean fg = true;
    private ValueCallback<Uri[]> filePathCb;
    private String pendingGo = null;
    private String pendingShare = null;
    private String pendingTask = null;
    private String pendingCall = null;
    private android.webkit.PermissionRequest camReq = null;
    private boolean wantVoiceBg = false;
    private boolean wantWake = false;
    private Uri camUri = null;
    private LinearLayout lockView;
    private final Handler ui = new Handler(Looper.getMainLooper());

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        sp = getSharedPreferences("relay", MODE_PRIVATE);
        base = sp.getString("server", "");
        lockOn = sp.getBoolean("lock", false);
        RelayAccessibility.ctlOn = sp.getBoolean("ctl", false);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(INK);
        root.setFitsSystemWindows(true);

        web = new WebView(this);
        web.setBackgroundColor(INK);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false); // lets human voices play without a tap each time
        s.setAllowFileAccess(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        s.setUserAgentString(s.getUserAgentString() + " RelayApp/1.0");
        web.addJavascriptInterface(new Bridge(), "Android");
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final android.webkit.PermissionRequest req) {
                runOnUiThread(() -> {
                    try {
                        boolean wantsCam = false;
                        for (String r : req.getResources()) if (android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(r)) wantsCam = true;
                        if (!wantsCam) { req.deny(); return; }
                        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                            req.grant(new String[]{android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                        } else {
                            camReq = req;
                            requestPermissions(new String[]{Manifest.permission.CAMERA}, 9);
                        }
                    } catch (Exception e) {
                        try { req.deny(); } catch (Exception ignored) { }
                    }
                });
            }

            @Override
            public boolean onShowFileChooser(WebView w, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (filePathCb != null) filePathCb.onReceiveValue(null);
                filePathCb = cb;
                if (p.isCaptureEnabled() && android.os.Build.VERSION.SDK_INT >= 29) {
                    try {
                        android.content.ContentValues cv = new android.content.ContentValues();
                        cv.put(android.provider.MediaStore.Images.Media.DISPLAY_NAME, "relay_" + System.currentTimeMillis() + ".jpg");
                        cv.put(android.provider.MediaStore.Images.Media.MIME_TYPE, "image/jpeg");
                        cv.put(android.provider.MediaStore.Images.Media.RELATIVE_PATH, "Pictures/Relay");
                        camUri = getContentResolver().insert(android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI, cv);
                        Intent ci = new Intent(android.provider.MediaStore.ACTION_IMAGE_CAPTURE);
                        ci.putExtra(android.provider.MediaStore.EXTRA_OUTPUT, camUri);
                        startActivityForResult(ci, 56);
                        return true;
                    } catch (Exception e) {
                        filePathCb = null;
                        return false;
                    }
                }
                try {
                    startActivityForResult(p.createIntent(), 55);
                } catch (Exception e) {
                    filePathCb = null;
                    return false;
                }
                return true;
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                String host = Uri.parse(base).getHost();
                if (host != null && host.equals(u.getHost())) return false;
                openExternal(u.toString());
                return true;
            }

            @Override
            public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (r.isForMainFrame()) showProblem("Can't reach your relay. Check your internet connection.");
            }
        });
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        splash = new LinearLayout(this);
        splash.setOrientation(LinearLayout.VERTICAL);
        splash.setGravity(Gravity.CENTER);
        splash.setBackgroundColor(INK);
        splash.setPadding(60, 60, 60, 60);
        splashText = new TextView(this);
        splashText.setTextColor(Color.parseColor("#ECEEFB"));
        splashText.setTextSize(17);
        splashText.setGravity(Gravity.CENTER);
        splash.addView(splashText);
        retry = new Button(this);
        retry.setText("Try again");
        retry.setOnClickListener(v -> boot());
        change = new Button(this);
        change.setText("Change relay address");
        change.setOnClickListener(v -> askServer());
        splash.addView(retry);
        splash.addView(change);
        root.addView(splash, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        lockView = new LinearLayout(this);
        lockView.setOrientation(LinearLayout.VERTICAL);
        lockView.setGravity(Gravity.CENTER);
        lockView.setBackgroundColor(INK);
        TextView lt = new TextView(this);
        lt.setText("Relay is locked");
        lt.setTextColor(Color.parseColor("#ECEEFB"));
        lt.setTextSize(18);
        lt.setGravity(Gravity.CENTER);
        lockView.addView(lt);
        Button ub = new Button(this);
        ub.setText("Unlock");
        ub.setOnClickListener(v -> lockNow());
        lockView.addView(ub);
        lockView.setVisibility(View.GONE);
        root.addView(lockView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        tts = new TextToSpeech(this, status -> {
            if (status != TextToSpeech.SUCCESS) return;
            tts.setLanguage(Locale.getDefault());
            tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String id) { }
                @Override public void onDone(String id) { js("window.__spoke('" + id + "')"); }
                @Override public void onError(String id) { js("window.__spoke('" + id + "')"); }
                @Override public void onStop(String id, boolean interrupted) { js("window.__spoke('" + id + "')"); }
            });
            ttsReady = true;
        });

        handleIntent(getIntent());
        try { Calls.rearmAll(this); if (getSharedPreferences(BatteryWatch.PREFS, MODE_PRIVATE).getBoolean("enabled", false)) BatteryWatch.schedule(this, 60 * 1000L); } catch (Exception ignored) { }
        if (base.isEmpty()) askServer(); else boot();
    }

    @Override
    protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        setIntent(i);
        handleIntent(i);
        if (pendingCode != null && !base.isEmpty()) boot();
    }

    private void handleIntent(Intent i) {
        Uri d = i == null ? null : i.getData();
        if (d != null && "relayapp".equals(d.getScheme())) pendingCode = d.getQueryParameter("code");
        if (i != null && Intent.ACTION_SEND.equals(i.getAction()) && i.getStringExtra(Intent.EXTRA_TEXT) != null) {
            pendingShare = i.getStringExtra(Intent.EXTRA_TEXT);
            i.setAction(null);
            if (web != null) js("window.__go&&window.__go()");
        }
        if (i != null && "task".equals(i.getStringExtra("go")) && i.getStringExtra("ai") != null) {
            pendingTask = i.getStringExtra("ai") + "\n" + (i.getStringExtra("prompt") == null ? "" : i.getStringExtra("prompt"));
            i.removeExtra("go");
            if (web != null) js("window.__go&&window.__go()");
        }
        if (i != null && "call".equals(i.getStringExtra("go"))) {
            try {
                JSONObject o = new JSONObject();
                o.put("ai", i.getStringExtra("ai") == null ? "" : i.getStringExtra("ai"));
                o.put("type", i.getStringExtra("type") == null ? "audio" : i.getStringExtra("type"));
                o.put("say", i.getStringExtra("say") == null ? "" : i.getStringExtra("say"));
                o.put("id", i.getStringExtra("id") == null ? "" : i.getStringExtra("id"));
                pendingCall = o.toString();
            } catch (Exception ignored) { }
            i.removeExtra("go");
            if (web != null) js("window.__go&&window.__go()");
        }
        if (i != null && i.getStringExtra("go") != null) {
            pendingGo = i.getStringExtra("go");
            i.removeExtra("go");
            if (web != null) js("window.__go&&window.__go()");
        }
    }

    private void showSplash(String msg, boolean problem) {
        splashText.setText(msg);
        retry.setVisibility(problem ? View.VISIBLE : View.GONE);
        change.setVisibility(problem ? View.VISIBLE : View.GONE);
        splash.setVisibility(View.VISIBLE);
    }

    private void showProblem(String msg) { showSplash(msg, true); }

    private void askServer() {
        final EditText in = new EditText(this);
        in.setHint("https://your-relay.onrender.com");
        in.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        in.setText(base);
        new AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
                .setTitle("Your relay address")
                .setMessage("Paste the web address of your RelayAPI site.")
                .setView(in)
                .setCancelable(!base.isEmpty())
                .setPositiveButton("Save", (d, w) -> {
                    String v = in.getText().toString().trim();
                    if (v.isEmpty()) { askServer(); return; }
                    if (!v.startsWith("http")) v = "https://" + v;
                    while (v.endsWith("/")) v = v.substring(0, v.length() - 1);
                    base = v;
                    sp.edit().putString("server", base).apply();
                    boot();
                })
                .show();
    }

    /** Render's free tier sleeps: wait for the relay to wake up, then load the app page. */
    private void boot() {
        final int id = ++bootId;
        showSplash("Waking your relay…", false);
        final String target = base;
        new Thread(() -> {
            long end = System.currentTimeMillis() + 120000;
            boolean ok = false;
            while (System.currentTimeMillis() < end && id == bootId) {
                try {
                    HttpURLConnection c = (HttpURLConnection) new URL(target + "/healthz").openConnection();
                    c.setConnectTimeout(8000);
                    c.setReadTimeout(8000);
                    int code = c.getResponseCode();
                    c.disconnect();
                    if (code == 200) { ok = true; break; }
                } catch (Exception ignored) { }
                try { Thread.sleep(3000); } catch (InterruptedException e) { return; }
            }
            final boolean up = ok;
            ui.post(() -> {
                if (id != bootId) return;
                if (up) {
                    splash.setVisibility(View.GONE);
                    String url = target + "/app/";
                    if (pendingCode != null) { url += "?code=" + Uri.encode(pendingCode); pendingCode = null; }
                    web.loadUrl(url);
                } else showProblem("Your relay did not wake up. Check the address and your connection.");
            });
        }).start();
    }

    private void openExternal(String url) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (Exception ignored) { }
    }

    @Override
    public void onBackPressed() {
        if (web != null && web.canGoBack()) web.goBack(); else super.onBackPressed();
    }

    /** Functions the web app can call. */
    private class Bridge {
        @JavascriptInterface public String server() { return base; }
        @JavascriptInterface public void setIcons(String json) { IconCache.save(MainActivity.this, json); }
        @JavascriptInterface public void shareText(final String title, final String text) {
            MainActivity.this.runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Intent.ACTION_SEND);
                    i.setType("text/plain");
                    i.putExtra(Intent.EXTRA_SUBJECT, title);
                    i.putExtra(Intent.EXTRA_TEXT, text);
                    Intent c = Intent.createChooser(i, "Save or share " + title);
                    c.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    MainActivity.this.startActivity(c);
                } catch (Exception ignored) { }
            });
        }

        @JavascriptInterface public String version() {
            try {
                PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
                return String.valueOf(pi.versionCode);
            } catch (Exception e) { return "0"; }
        }

        @JavascriptInterface public boolean lockOn() { return lockOn; }

        @JavascriptInterface public void setLock(boolean on) {
            lockOn = on;
            sp.edit().putBoolean("lock", on).apply();
            if (on) unlocked = true;
        }

        @JavascriptInterface public void setServer() { ui.post(MainActivity.this::askServer); }

        @JavascriptInterface public void googleSignIn() { openExternal(base + "/app/?handoff=1"); }

        @JavascriptInterface public void openExternalUrl(String url) { openExternal(url); }

        @JavascriptInterface public void copy(String text) {
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            cm.setPrimaryClip(ClipData.newPlainText("relay", text));
        }

        @JavascriptInterface public boolean voiceOk() { return SpeechRecognizer.isRecognitionAvailable(MainActivity.this); }

        @JavascriptInterface public void listen() {
            ui.post(() -> {
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 7);
                    return;
                }
                startRec();
            });
        }

        @JavascriptInterface public void stopListen() {
            ui.post(() -> { if (rec != null) { rec.cancel(); rec.destroy(); rec = null; } });
        }

        @JavascriptInterface public void speak(final String id, final String text, final float pitch, final float rate, final int vi) {
            ui.post(() -> speakNow(id, text, pitch, rate, vi));
        }

        @JavascriptInterface public void stopSpeak() {
            ui.post(() -> { if (tts != null) tts.stop(); });
        }

        @JavascriptInterface public boolean ctlOn() { return RelayAccessibility.ctlOn; }

        @JavascriptInterface public void setCtl(boolean on) {
            RelayAccessibility.ctlOn = on;
            sp.edit().putBoolean("ctl", on).apply();
        }

        @JavascriptInterface public boolean a11yConnected() { return RelayAccessibility.inst != null; }

        @JavascriptInterface public void openA11y() {
            ui.post(() -> startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)));
        }

        @JavascriptInterface public boolean hasCamera() { return android.os.Build.VERSION.SDK_INT >= 29; }

        @JavascriptInterface public void keepOn(final boolean on) {
            ui.post(() -> {
                if (on) getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        @JavascriptInterface public void scheduleTask(String id, String ai, String prompt, double atMs, boolean daily) {
            try {
                org.json.JSONObject o = new org.json.JSONObject();
                o.put("ai", ai); o.put("prompt", prompt); o.put("at", (long) atMs); o.put("daily", daily);
                getSharedPreferences("tasks", MODE_PRIVATE).edit().putString(id, o.toString()).apply();
                Intent i = new Intent(MainActivity.this, TaskReceiver.class);
                i.putExtra("id", id);
                i.putExtra("ai", ai);
                i.putExtra("prompt", prompt);
                i.putExtra("daily", daily);
                PendingIntent pi = PendingIntent.getBroadcast(MainActivity.this, id.hashCode(), i,
                        PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
                AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, (long) atMs, pi);
            } catch (Exception ignored) { }
        }

        @JavascriptInterface public void cancelTask(String id) {
            try {
                getSharedPreferences("tasks", MODE_PRIVATE).edit().remove(id).apply();
                Intent i = new Intent(MainActivity.this, TaskReceiver.class);
                PendingIntent pi = PendingIntent.getBroadcast(MainActivity.this, id.hashCode(), i,
                        PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
                ((AlarmManager) getSystemService(Context.ALARM_SERVICE)).cancel(pi);
            } catch (Exception ignored) { }
        }

        /** Listens for AI names while Relay is closed. json: {"on":true,"map":{"miles":["Miles","Myles"],...}} (AI name -> spoken names) */
        @JavascriptInterface public void wakeBgSet(final String json) {
            ui.post(() -> {
                try {
                    JSONObject o = new JSONObject(json);
                    getSharedPreferences(WakeService.PREFS, MODE_PRIVATE).edit().putString("json", json).apply();
                    if (!o.optBoolean("on", false)) { wantWake = false; stopService(new Intent(MainActivity.this, WakeService.class)); return; }
                    if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) startForegroundService(new Intent(MainActivity.this, WakeService.class));
                    else { wantWake = true; requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 12); }
                } catch (Exception ignored) { }
            });
        }

        /** Quick-start calls: long-press app icon shortcuts and the quick-settings tile. json: {"items":[{"ai","type","label"}],"tile":{"ai","type"}} */
        @JavascriptInterface public void quickSet(final String json) {
            ui.post(() -> {
                try {
                    JSONObject o = new JSONObject(json);
                    getSharedPreferences("quick", MODE_PRIVATE).edit().putString("json", json).apply();
                    android.content.pm.ShortcutManager sm = getSystemService(android.content.pm.ShortcutManager.class);
                    if (sm == null) return;
                    org.json.JSONArray items = o.optJSONArray("items");
                    java.util.List<android.content.pm.ShortcutInfo> list = new java.util.ArrayList<>();
                    for (int k = 0; items != null && k < items.length() && k < 4; k++) {
                        JSONObject it = items.getJSONObject(k);
                        String a = it.optString("ai", ""), t = it.optString("type", "audio");
                        if (a.isEmpty()) continue;
                        String label = it.optString("label", a);
                        Intent in = RingService.answerIntent(MainActivity.this, a, t, "", "quick");
                        in.setAction(Intent.ACTION_VIEW);
                        list.add(new android.content.pm.ShortcutInfo.Builder(MainActivity.this, t + "-" + a)
                                .setShortLabel(label.length() > 14 ? label.substring(0, 14) : label)
                                .setLongLabel(label)
                                .setIcon(android.graphics.drawable.Icon.createWithResource(MainActivity.this, getApplicationInfo().icon))
                                .setIntent(in)
                                .build());
                    }
                    sm.setDynamicShortcuts(list);
                } catch (Exception ignored) { }
            });
        }

        /** Offers to add the "Call an AI" tile to quick settings (Android 13 and newer ask with one tap; older versions get instructions). */
        @JavascriptInterface public void quickAddTile() {
            ui.post(() -> {
                try {
                    if (android.os.Build.VERSION.SDK_INT >= 33) {
                        android.app.StatusBarManager sb = getSystemService(android.app.StatusBarManager.class);
                        sb.requestAddTileService(new android.content.ComponentName(MainActivity.this, CallTile.class), "Call an AI",
                                android.graphics.drawable.Icon.createWithResource(MainActivity.this, R.drawable.ic_call), getMainExecutor(), r -> { });
                    } else {
                        android.widget.Toast.makeText(MainActivity.this, "Swipe down twice, tap the pencil, and drag \"Call an AI\" into your tiles", android.widget.Toast.LENGTH_LONG).show();
                    }
                } catch (Exception ignored) { }
            });
        }

        @JavascriptInterface public boolean wakeBgRunning() { return WakeService.running; }

        @JavascriptInterface public void voiceBg(final boolean on) {
            ui.post(() -> {
                if (!on) { wantVoiceBg = false; stopService(new Intent(MainActivity.this, VoiceService.class)); return; }
                if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) startForegroundService(new Intent(MainActivity.this, VoiceService.class));
                else wantVoiceBg = true;
            });
        }

        // ----- AI calls that ring even when the app is closed, and the low-battery watch -----
        @JavascriptInterface public void scheduleCall(String id, String json) {
            try {
                getSharedPreferences(Calls.PREFS, MODE_PRIVATE).edit().putString(id, json).apply();
                Calls.arm(MainActivity.this, id);
            } catch (Exception ignored) { }
        }

        @JavascriptInterface public void cancelCall(String id) {
            try {
                Calls.cancel(MainActivity.this, id);
                getSharedPreferences(Calls.PREFS, MODE_PRIVATE).edit().remove(id).apply();
            } catch (Exception ignored) { }
        }

        @JavascriptInterface public void testCall(String ai, String type, String say, int seconds) {
            try {
                JSONObject o = new JSONObject();
                o.put("ai", ai); o.put("type", type); o.put("say", say); o.put("label", "Test call");
                o.put("days", 0); o.put("on", true); o.put("at", System.currentTimeMillis() + Math.max(3, seconds) * 1000L);
                getSharedPreferences(Calls.PREFS, MODE_PRIVATE).edit().putString("__test", o.toString()).apply();
                Calls.arm(MainActivity.this, "__test");
            } catch (Exception ignored) { }
        }

        @JavascriptInterface public String takeCall() { String g = pendingCall; pendingCall = null; return g == null ? "" : g; }

        @JavascriptInterface public void batterySet(String json) {
            try { BatteryWatch.set(MainActivity.this, new JSONObject(json)); } catch (Exception ignored) { }
        }

        @JavascriptInterface public String batteryGet() {
            try {
                JSONObject o = BatteryWatch.get(MainActivity.this), s = BatteryWatch.status(MainActivity.this);
                o.put("level", s.optInt("level", -1)); o.put("charging", s.optBoolean("charging")); o.put("screenOn", s.optBoolean("screenOn"));
                return o.toString();
            } catch (Exception e) { return "{}"; }
        }

        @JavascriptInterface public void testAlarm() {
            try { RingService.start(MainActivity.this, "alarm", "", "", "This is a test of the battery wake-up alarm", "Test", "test"); } catch (Exception ignored) { }
        }

        @JavascriptInterface public String callPerms() {
            try {
                JSONObject o = new JSONObject();
                NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                o.put("fullScreen", android.os.Build.VERSION.SDK_INT < 34 || nm.canUseFullScreenIntent());
                o.put("notifications", nm.areNotificationsEnabled());
                android.os.PowerManager pm = (android.os.PowerManager) getSystemService(Context.POWER_SERVICE);
                o.put("unrestricted", pm.isIgnoringBatteryOptimizations(getPackageName()));
                return o.toString();
            } catch (Exception e) { return "{}"; }
        }

        @JavascriptInterface public void openCallSettings(final String what) {
            ui.post(() -> {
                try {
                    Intent i;
                    if ("fullScreen".equals(what) && android.os.Build.VERSION.SDK_INT >= 34) {
                        i = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:" + getPackageName()));
                    } else if ("unrestricted".equals(what)) {
                        i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()));
                    } else {
                        i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
                    }
                    startActivity(i);
                } catch (Exception e) {
                    try { startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()))); } catch (Exception ignored) { }
                }
            });
        }

        @JavascriptInterface public String takeTask() { String g = pendingTask; pendingTask = null; return g == null ? "" : g; }

        @JavascriptInterface public String takeShare() { String g = pendingShare; pendingShare = null; return g == null ? "" : g; }

        @JavascriptInterface public String takeGo() { String g = pendingGo; pendingGo = null; return g == null ? "" : g; }

        @JavascriptInterface public void askNotifyPerm() {
            ui.post(() -> {
                if (android.os.Build.VERSION.SDK_INT >= 33
                        && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 77);
                }
            });
        }

        @JavascriptInterface public void notifyDone(final String title, final String text) {
            ui.post(() -> showDone(title, text));
        }

        @JavascriptInterface public String phone(String json) {
            try {
                return doAction(new JSONObject(json));
            } catch (Exception e) {
                return "Failed: " + e.getMessage();
            }
        }
    }

    private void showDone(String title, String text) {
        if (fg) return;
        try {
            if (android.os.Build.VERSION.SDK_INT >= 33
                    && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) return;
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            NotificationChannel ch = new NotificationChannel("replies", "Finished replies", NotificationManager.IMPORTANCE_DEFAULT);
            nm.createNotificationChannel(ch);
            Intent i = new Intent(this, MainActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent pi = PendingIntent.getActivity(this, 0, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            String body = text == null ? "" : text.trim();
            if (body.length() > 140) body = body.substring(0, 140) + "...";
            Notification n = new Notification.Builder(this, "replies")
                    .setSmallIcon(android.R.drawable.stat_notify_chat)
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(new Notification.BigTextStyle().bigText(body))
                    .setContentIntent(pi)
                    .setAutoCancel(true)
                    .build();
            nm.notify((int) (System.currentTimeMillis() % 100000), n);
        } catch (Exception ignored) { }
    }

    @Override
    protected void onPause() {
        fg = false;
        WakeService.paused = false;
        if (!authing) pausedAt = System.currentTimeMillis();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        fg = true;
        WakeService.paused = true;
        if (lockOn && !authing && (!unlocked || System.currentTimeMillis() - pausedAt > 30000)) lockNow();
    }

    private void lockNow() {
        KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
        if (km == null || !km.isDeviceSecure()) {
            lockOn = false;
            sp.edit().putBoolean("lock", false).apply();
            lockView.setVisibility(View.GONE);
            return;
        }
        Intent i = km.createConfirmDeviceCredentialIntent("Relay", "Unlock to continue");
        if (i == null) { lockView.setVisibility(View.GONE); return; }
        unlocked = false;
        lockView.setVisibility(View.VISIBLE);
        authing = true;
        startActivityForResult(i, 9);
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req == 56) {
            if (filePathCb != null) {
                if (res == RESULT_OK && camUri != null) filePathCb.onReceiveValue(new Uri[]{camUri});
                else {
                    filePathCb.onReceiveValue(null);
                    if (camUri != null) { try { getContentResolver().delete(camUri, null, null); } catch (Exception ignored) { } }
                }
                filePathCb = null;
            }
            camUri = null;
            return;
        }
        if (req == 55) {
            if (filePathCb != null) { filePathCb.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(res, data)); filePathCb = null; }
            return;
        }
        if (req == 9) {
            authing = false;
            if (res == RESULT_OK) {
                unlocked = true;
                pausedAt = System.currentTimeMillis();
                lockView.setVisibility(View.GONE);
            }
        }
    }

    private String resolveNumber(JSONObject a) throws Exception {
        String n = a.optString("number", "").trim();
        if (n.matches(".*\\d{3,}.*")) return n;
        String name = a.optString("name", n).trim();
        if (name.isEmpty()) throw new Exception("No number or contact name given");
        if (checkSelfPermission(Manifest.permission.READ_CONTACTS) != PackageManager.PERMISSION_GRANTED) {
            ui.post(() -> requestPermissions(new String[]{Manifest.permission.READ_CONTACTS}, 8));
            throw new Exception("Allow contacts access, then press Run again");
        }
        Cursor c = getContentResolver().query(ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                new String[]{ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME, ContactsContract.CommonDataKinds.Phone.NUMBER},
                ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME + " LIKE ?", new String[]{"%" + name + "%"}, null);
        String first = null, exact = null;
        if (c != null) {
            try {
                while (c.moveToNext()) {
                    String dn = c.getString(0), num = c.getString(1);
                    if (first == null) first = num;
                    if (exact == null && dn != null && dn.equalsIgnoreCase(name)) exact = num;
                }
            } finally { c.close(); }
        }
        String r = exact != null ? exact : first;
        if (r == null) throw new Exception("No contact named " + name);
        return r;
    }

    private void js(final String code) {
        ui.post(() -> web.evaluateJavascript(code, null));
    }

    private void speakNow(String id, String text, float pitch, float rate, int vi) {
        if (!ttsReady) { js("window.__spoke('" + id + "')"); return; }
        try {
            List<Voice> vs = new ArrayList<>();
            String lang = Locale.getDefault().getLanguage();
            for (Voice v : tts.getVoices()) {
                if (v.getLocale().getLanguage().equals(lang) && !v.getFeatures().contains("notInstalled")) vs.add(v);
            }
            Collections.sort(vs, Comparator.comparing(Voice::getName));
            if (!vs.isEmpty()) tts.setVoice(vs.get(Math.abs(vi) % vs.size()));
        } catch (Exception ignored) { }
        tts.setPitch(pitch);
        tts.setSpeechRate(rate);
        if (text.length() > 3900) text = text.substring(0, 3900);
        if (tts.speak(text, TextToSpeech.QUEUE_FLUSH, null, id) != TextToSpeech.SUCCESS) js("window.__spoke('" + id + "')");
    }

    private void startRec() {
        if (rec != null) { rec.destroy(); rec = null; }
        rec = SpeechRecognizer.createSpeechRecognizer(this);
        rec.setRecognitionListener(new RecognitionListener() {
            @Override public void onReadyForSpeech(Bundle b) { }
            @Override public void onBeginningOfSpeech() { }
            @Override public void onRmsChanged(float v) { }
            @Override public void onBufferReceived(byte[] b) { }
            @Override public void onEndOfSpeech() { }
            @Override public void onEvent(int t, Bundle b) { }
            @Override public void onError(int code) { js("window.__heardErr('" + code + "')"); }
            @Override public void onPartialResults(Bundle b) {
                ArrayList<String> r = b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                if (r != null && !r.isEmpty()) js("window.__heard(" + JSONObject.quote(r.get(0)) + ",false)");
            }
            @Override public void onResults(Bundle b) {
                ArrayList<String> r = b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                if (r != null && !r.isEmpty()) js("window.__heard(" + JSONObject.quote(r.get(0)) + ",true)");
                else js("window.__heardErr('7')");
            }
        });
        Intent i = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        i.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        i.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true);
        i.putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, getPackageName());
        rec.startListening(i);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] res) {
        super.onRequestPermissionsResult(code, perms, res);
        if (code == 9) {
            if (camReq != null) {
                try {
                    if (res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED) camReq.grant(new String[]{android.webkit.PermissionRequest.RESOURCE_VIDEO_CAPTURE});
                    else camReq.deny();
                } catch (Exception ignored) { }
                camReq = null;
            }
            return;
        }
        if (code == 77) return;
        if (code == 12) {
            if (wantWake && res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED) { wantWake = false; try { startForegroundService(new Intent(this, WakeService.class)); } catch (Exception ignored) { } }
            return;
        }
        if (wantVoiceBg && res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED && perms.length > 0 && android.Manifest.permission.RECORD_AUDIO.equals(perms[0])) {
            wantVoiceBg = false;
            try { startForegroundService(new Intent(this, VoiceService.class)); } catch (Exception ignored) { }
        }
        if (code != 7) return;
        if (res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED) startRec();
        else js("window.__heardErr('perm')");
    }

    @Override
    protected void onDestroy() {
        if (rec != null) rec.destroy();
        if (tts != null) { tts.stop(); tts.shutdown(); }
        super.onDestroy();
    }

    /** Short names people say -> the app id. The first entry of each row is the package, the rest are names for it. */
    private static final String[][] APP_ALIASES = {
        {"com.instagram.android", "ig", "insta", "instagram", "instagrm", "instagrma", "~com.instagram.lite"},
        {"com.whatsapp.w4b", "wa business", "whatsapp business", "business whatsapp", "wab", "wa biz", "whatsapp biz"},
        {"com.whatsapp", "wa", "whatsapp", "whats app", "watsapp", "whatsap", "~com.whatsapp.w4b"},
        {"com.google.android.youtube", "yt", "youtube", "you tube", "utube"},
        {"com.google.android.apps.youtube.music", "yt music", "youtube music"},
        {"com.facebook.katana", "fb", "facebook", "face book", "~com.facebook.lite"},
        {"com.facebook.orca", "messenger", "fb messenger", "facebook messenger", "~com.facebook.mlite"},
        {"com.zhiliaoapp.musically", "tiktok", "tik tok", "tt", "~com.zhiliaoapp.musically.go"},
        {"com.zhiliaoapp.musically.go", "tiktok lite", "tik tok lite"},
        {"com.snapchat.android", "snap", "snapchat"},
        {"com.twitter.android", "twitter", "x", "tweet"},
        {"org.telegram.messenger", "tg", "telegram"},
        {"com.google.android.gm", "gmail", "mail", "g mail"},
        {"com.google.android.apps.maps", "maps", "google maps", "gmaps"},
        {"com.android.chrome", "chrome", "browser", "google chrome"},
        {"com.google.android.apps.photos", "photos", "google photos"},
        {"com.android.vending", "play store", "playstore", "google play", "store"},
        {"com.spotify.music", "spotify", "music"},
        {"com.netflix.mediaclient", "netflix"},
        {"us.zoom.videomeet", "zoom"},
        {"com.google.android.apps.meetings", "meet", "google meet"},
        {"com.google.android.apps.docs", "drive", "google drive"},
        {"com.google.android.calculator", "calculator", "calc"},
        {"com.google.android.deskclock", "clock", "alarm clock"},
        {"com.google.android.dialer", "phone", "dialer"},
        {"com.google.android.apps.messaging", "messages", "sms", "texts"}
    };

    private static String norm(String s) { return s.toLowerCase(Locale.ROOT).replaceAll("[^a-z0-9]+", " ").trim(); }

    private static int lev(String a, String b) {
        int[] p = new int[b.length() + 1];
        for (int j = 0; j <= b.length(); j++) p[j] = j;
        for (int i = 1; i <= a.length(); i++) {
            int[] c = new int[b.length() + 1];
            c[0] = i;
            for (int j = 1; j <= b.length(); j++)
                c[j] = Math.min(Math.min(p[j] + 1, c[j - 1] + 1), p[j - 1] + (a.charAt(i - 1) == b.charAt(j - 1) ? 0 : 1));
            p = c;
        }
        return p[b.length()];
    }

    /** "ig", "wa business", "yt", a typo... -> the installed app. Null (and the closest names in hint) when nothing fits. */
    private static ResolveInfo findApp(PackageManager pm, List<ResolveInfo> apps, String wantRaw, StringBuilder hint) {
        String want = norm(wantRaw), wantC = want.replace(" ", "");
        for (String[] g : APP_ALIASES) {
            boolean hit = false;
            String longest = g[1];
            for (int k = 1; k < g.length; k++) {
                if (g[k].startsWith("~")) continue; // "~package" = a sibling app (Business / Lite) to use when the main one is not installed
                String al = norm(g[k]);
                if (al.equals(want) || al.replace(" ", "").equals(wantC)) hit = true;
                if (g[k].length() > longest.length()) longest = g[k];
            }
            if (!hit) continue;
            for (ResolveInfo r : apps) if (r.activityInfo.packageName.equals(g[0])) return r;
            for (int k = 1; k < g.length; k++) if (g[k].startsWith("~")) for (ResolveInfo r : apps) if (r.activityInfo.packageName.equals(g[k].substring(1))) return r;
            want = norm(longest); // not installed under that id: look for it by its full name instead
            wantC = want.replace(" ", "");
            break;
        }
        ResolveInfo best = null;
        int bestScore = 0, bestLen = 0;
        for (ResolveInfo r : apps) {
            String label = norm(String.valueOf(r.loadLabel(pm))), lc = label.replace(" ", "");
            int sc = 0;
            if (lc.equals(wantC)) sc = 100;
            else if (wantC.length() >= 2 && lc.startsWith(wantC)) sc = 80 - Math.min(20, lc.length() - wantC.length());
            else if (want.length() >= 3 && label.contains(want)) sc = 60;
            else if (lc.length() >= 3 && wantC.contains(lc)) sc = 50;
            else if (wantC.length() >= 4 && lev(lc, wantC) <= (wantC.length() >= 7 ? 2 : 1)) sc = 40;
            if (sc > bestScore || (sc == bestScore && sc > 0 && label.length() < bestLen)) { bestScore = sc; best = r; bestLen = label.length(); }
        }
        if (best == null && hint != null) {
            final String wc = wantC;
            final PackageManager fpm = pm;
            List<ResolveInfo> sorted = new java.util.ArrayList<>(apps);
            java.util.Collections.sort(sorted, (x, y) -> lev(norm(String.valueOf(x.loadLabel(fpm))).replace(" ", ""), wc) - lev(norm(String.valueOf(y.loadLabel(fpm))).replace(" ", ""), wc));
            for (int k = 0; k < Math.min(3, sorted.size()); k++) hint.append(k > 0 ? ", " : "").append(sorted.get(k).loadLabel(pm));
        }
        return best;
    }

    private String doAction(JSONObject a) throws Exception {
        String act = a.optString("action");
        Intent i;
        switch (act) {
            case "open_app": {
                String want = a.optString("name").trim();
                if (want.isEmpty()) return "No app name given";
                PackageManager pm = getPackageManager();
                Intent main = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
                List<ResolveInfo> apps = pm.queryIntentActivities(main, 0);
                StringBuilder hint = new StringBuilder();
                ResolveInfo best = findApp(pm, apps, want, hint);
                if (best == null) return "Could not find an app called " + want + (hint.length() > 0 ? ". Closest installed apps: " + hint : "");
                i = pm.getLaunchIntentForPackage(best.activityInfo.packageName);
                if (i == null) return "Could not open that app";
                launch(i);
                return "Opened " + best.loadLabel(pm);
            }
            case "open_url": {
                String u = a.optString("url");
                if (!(u.startsWith("http://") || u.startsWith("https://"))) u = "https://" + u;
                launch(new Intent(Intent.ACTION_VIEW, Uri.parse(u)));
                return "Opened link";
            }
            case "dial":
                launch(new Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + Uri.encode(resolveNumber(a)))));
                return "Dialer opened";
            case "sms":
                i = new Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + Uri.encode(resolveNumber(a))));
                i.putExtra("sms_body", a.optString("body"));
                launch(i);
                return "Message drafted. Press send in your messages app.";
            case "email":
                i = new Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:" + a.optString("to")));
                i.putExtra(Intent.EXTRA_SUBJECT, a.optString("subject"));
                i.putExtra(Intent.EXTRA_TEXT, a.optString("body"));
                launch(i);
                return "Email draft opened";
            case "whatsapp": { // open a chat with the message already typed (WhatsApp or WhatsApp Business); the user presses send
                String num = resolveNumber(a);
                String digits = num.replaceAll("[^0-9+]", "");
                if (!digits.startsWith("+")) {
                    String iso = "";
                    try { iso = ((android.telephony.TelephonyManager) getSystemService(TELEPHONY_SERVICE)).getNetworkCountryIso(); } catch (Exception ignored) { }
                    if (iso == null || iso.isEmpty()) iso = Locale.getDefault().getCountry();
                    String e164 = android.telephony.PhoneNumberUtils.formatNumberToE164(digits, iso == null ? "" : iso.toUpperCase(Locale.ROOT));
                    if (e164 != null) digits = e164;
                }
                digits = digits.replaceAll("[^0-9]", "");
                if (digits.startsWith("00")) digits = digits.substring(2);
                PackageManager wpm = getPackageManager();
                boolean wantBiz = a.optBoolean("business", false) || a.optString("app").toLowerCase(Locale.ROOT).contains("business");
                String[] order = wantBiz ? new String[]{"com.whatsapp.w4b", "com.whatsapp"} : new String[]{"com.whatsapp", "com.whatsapp.w4b"};
                String pkg = null;
                for (String p : order) if (wpm.getLaunchIntentForPackage(p) != null) { pkg = p; break; }
                i = new Intent(Intent.ACTION_VIEW, Uri.parse("https://wa.me/" + digits + "?text=" + Uri.encode(a.optString("text", a.optString("body", "")))));
                if (pkg != null) i.setPackage(pkg);
                launch(i);
                return (pkg == null ? "Opened the WhatsApp link" : "Opened " + (pkg.endsWith("w4b") ? "WhatsApp Business" : "WhatsApp")) + " with the message ready. Press send.";
            }
            case "search":
                launch(new Intent(Intent.ACTION_VIEW, Uri.parse("https://www.google.com/search?q=" + Uri.encode(a.optString("query")))));
                return "Searching";
            case "map":
                launch(new Intent(Intent.ACTION_VIEW, Uri.parse("geo:0,0?q=" + Uri.encode(a.optString("query")))));
                return "Map opened";
            case "alarm":
                i = new Intent(AlarmClock.ACTION_SET_ALARM);
                i.putExtra(AlarmClock.EXTRA_HOUR, a.optInt("hour"));
                i.putExtra(AlarmClock.EXTRA_MINUTES, a.optInt("minute"));
                i.putExtra(AlarmClock.EXTRA_MESSAGE, a.optString("label", "Relay"));
                i.putExtra(AlarmClock.EXTRA_SKIP_UI, true);
                launch(i);
                return "Alarm set";
            case "timer":
                i = new Intent(AlarmClock.ACTION_SET_TIMER);
                i.putExtra(AlarmClock.EXTRA_LENGTH, a.optInt("seconds", 60));
                i.putExtra(AlarmClock.EXTRA_MESSAGE, a.optString("label", "Relay"));
                i.putExtra(AlarmClock.EXTRA_SKIP_UI, true);
                launch(i);
                return "Timer started";
            case "settings": {
                String p = a.optString("page", "main").toLowerCase(Locale.ROOT);
                String sa;
                switch (p) {
                    case "wifi": sa = Settings.ACTION_WIFI_SETTINGS; break;
                    case "bluetooth": sa = Settings.ACTION_BLUETOOTH_SETTINGS; break;
                    case "display": sa = Settings.ACTION_DISPLAY_SETTINGS; break;
                    case "sound": sa = Settings.ACTION_SOUND_SETTINGS; break;
                    case "battery": sa = Intent.ACTION_POWER_USAGE_SUMMARY; break;
                    case "apps": sa = Settings.ACTION_APPLICATION_SETTINGS; break;
                    case "location": sa = Settings.ACTION_LOCATION_SOURCE_SETTINGS; break;
                    default: sa = Settings.ACTION_SETTINGS;
                }
                launch(new Intent(sa));
                return "Settings opened";
            }
            case "share":
                i = new Intent(Intent.ACTION_SEND);
                i.setType("text/plain");
                i.putExtra(Intent.EXTRA_TEXT, a.optString("text"));
                launch(Intent.createChooser(i, "Share"));
                return "Share sheet opened";
            case "read_screen": return RelayAccessibility.read();
            case "tap": return RelayAccessibility.tap(a.optString("text"));
            case "type": return RelayAccessibility.type(a.optString("text"));
            case "scroll": return RelayAccessibility.scroll(a.optString("direction"));
            case "back": return RelayAccessibility.global("back");
            case "home": return RelayAccessibility.global("home");
            default:
                return "Unknown action: " + act;
        }
    }

    private void launch(final Intent i) {
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        startActivity(i);
    }
}
