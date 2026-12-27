package cn.edu.jy.exam;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintManager;
import android.provider.MediaStore;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * 原生薄桥实现（对应 src/native/bridge.ts 契约 v1）：
 * - secureGet / secureSet / secureRemove：Android Keystore AES-GCM 加密后存入应用私有 SharedPreferences，
 *   使 App 退出后台/被杀进程后刷新令牌仍可恢复登录态（首次实现缺此插件时 secureSet 为 no-op，重启必须重新登录）；
 * - info：版本名 / versionCode；
 * - openExternal：仅允许 http/https，交给系统浏览器；
 * - exit：关闭当前 Activity；
 * - visibility：前后台切换事件（防作弊切屏监测）。
 */
@CapacitorPlugin(name = "YjNative")
public class YjNativePlugin extends Plugin {
    private static final String PREFS = "yj_native_secure";
    private static final String KEY_ALIAS = "yj_native_secure_key_v1";
    private static final String PREFIX_PLAIN = "p:";
    private static final String PREFIX_KEYSTORE = "k:";

    /* ---------------- 考试防作弊 · 防小窗守护（答题页开启） ---------------- */
    private static final long FOCUS_LOSS_CONFIRM_MS = 280L;
    private static final Handler MAIN_HANDLER = new Handler(Looper.getMainLooper());
    private static WeakReference<YjNativePlugin> sInstance;

    private volatile boolean examGuardActive = false;
    private volatile boolean pluginResumed = false;
    private volatile boolean windowFocused = true;
    private Runnable pendingFocusLoss;
    /** 打印用离屏 WebView（保持强引用直到系统打印完成，避免被 GC 回收） */
    private WebView printWebView;

    @Override
    public void load() {
        sInstance = new WeakReference<>(this);
    }

    @Override
    protected void handleOnDestroy() {
        cancelPendingFocusLoss();
        examGuardActive = false;
        ExamGuardAccessibilityService.setGuardActive(false);
        YjNativePlugin cur = sInstance == null ? null : sInstance.get();
        if (cur == this) sInstance = null;
        super.handleOnDestroy();
    }

    /** 答题页进入时调用：开始监听小窗/悬浮窗；返回是否已开启无障碍守护 */
    @PluginMethod
    public void startExamGuard(PluginCall call) {
        examGuardActive = true;
        windowFocused = hasActivityWindowFocus();
        ExamGuardAccessibilityService.setGuardActive(true);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("accessibility", ExamGuardAccessibilityService.isEnabled(getContext()));
        call.resolve(ret);
    }

    /** 答题页离开 / 交卷后调用：停止监听并复位 */
    @PluginMethod
    public void stopExamGuard(PluginCall call) {
        examGuardActive = false;
        cancelPendingFocusLoss();
        ExamGuardAccessibilityService.setGuardActive(false);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    /** 查询防小窗守护是否可用 / 是否已开启无障碍 / 当前是否处于分屏或小窗 */
    @PluginMethod
    public void examGuardStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("supported", true);
        ret.put("active", examGuardActive);
        ret.put("accessibility", ExamGuardAccessibilityService.isEnabled(getContext()));
        ret.put("appMultiWindow", isActivityMultiWindowOrPip());
        call.resolve(ret);
    }

    /** 打开系统无障碍设置页，供考生开启「防小窗守护」 */
    @PluginMethod
    public void openAccessibilitySettings(PluginCall call) {
        try {
            Intent intent = new Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? "无法打开无障碍设置" : e.getMessage());
        }
    }

    /** 由 MainActivity.onResume / onPause 转发：确保答题页处于前台时才做小窗判定 */
    static void dispatchResumed(boolean resumed) {
        YjNativePlugin inst = sInstance == null ? null : sInstance.get();
        if (inst != null) inst.onActivityResumed(resumed);
    }

    /** 供无障碍服务判断：当前是否处于“答题页前台答题”状态 */
    static boolean isGuardForeground() {
        YjNativePlugin inst = sInstance == null ? null : sInstance.get();
        return inst != null && inst.examGuardActive && inst.pluginResumed;
    }

    /** 供无障碍服务判断：本应用自身是否处于分屏 / 自由小窗 / 画中画模式 */
    static boolean isAppInMultiWindowState() {
        YjNativePlugin inst = sInstance == null ? null : sInstance.get();
        return inst != null && inst.isActivityMultiWindowOrPip();
    }

    private void onActivityResumed(boolean resumed) {
        pluginResumed = resumed;
        if (!resumed) cancelPendingFocusLoss();
    }

    private boolean isActivityMultiWindowOrPip() {
        Activity a = getActivity();
        if (a == null) return false;
        try {
            if (Build.VERSION.SDK_INT >= 24 && a.isInMultiWindowMode()) return true;
            if (Build.VERSION.SDK_INT >= 24 && a.isInPictureInPictureMode()) return true;
        } catch (Exception ignored) {
            /* 个别 ROM 查询异常按非多窗口处理 */
        }
        return false;
    }

    /** 由 MainActivity.onWindowFocusChanged 转发 */
    static void dispatchWindowFocus(boolean hasFocus) {
        YjNativePlugin inst = sInstance == null ? null : sInstance.get();
        if (inst != null) inst.onWindowFocusChanged(hasFocus);
    }

    /** 由 MainActivity.onMultiWindowModeChanged / onPictureInPictureModeChanged 转发 */
    static void dispatchMultiWindow(boolean inMulti, String detail) {
        YjNativePlugin inst = sInstance == null ? null : sInstance.get();
        if (inst != null) inst.onAppMultiWindowChanged(inMulti, detail);
    }

    /** 由无障碍服务回调：检测到小窗（closed=是否已通过返回键关闭） */
    static void notifyFloatingWindow(String source, String packageName, boolean closed) {
        YjNativePlugin inst = sInstance == null ? null : sInstance.get();
        if (inst == null) return;
        JSObject data = new JSObject();
        data.put("type", "overlay");
        data.put("source", source == null ? "" : source);
        data.put("packageName", packageName == null ? "" : packageName);
        data.put("closed", closed);
        inst.notifyListeners("examGuard", data);
    }

    /** 无障碍服务开启状态变化（开启/关闭「防小窗守护」后通知前端刷新引导） */
    static void notifyGuardState(boolean enabled) {
        YjNativePlugin inst = sInstance == null ? null : sInstance.get();
        if (inst == null) return;
        JSObject data = new JSObject();
        data.put("type", "guard_state");
        data.put("accessibility", enabled);
        inst.notifyListeners("examGuard", data);
    }

    private void onWindowFocusChanged(boolean hasFocus) {
        windowFocused = hasFocus;
        cancelPendingFocusLoss();
        if (hasFocus) {
            /* 焦点回到考试页：通知前端结束本轮失焦兜底事件，下次失焦才重新计为新一轮 */
            if (examGuardActive) {
                JSObject back = new JSObject();
                back.put("type", "window_focus");
                back.put("source", "window_focus");
                notifyListeners("examGuard", back);
            }
            return;
        }
        if (!examGuardActive) return;
        Activity activity = getActivity();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
        /* 已真正切后台 / 被暂停：由切屏监测记为切屏，这里只负责“作答页仍在前台但被其他窗口遮挡” */
        if (!pluginResumed || (Build.VERSION.SDK_INT >= 24 && activity.isInMultiWindowMode())) return;
        /* 无障碍守护在线时使用精确窗口检测，避免通知栏等普通失焦误报 */
        if (ExamGuardAccessibilityService.isEnabled(getContext())) return;

        pendingFocusLoss = new Runnable() {
            @Override
            public void run() {
                pendingFocusLoss = null;
                if (!examGuardActive || !pluginResumed || windowFocused) return;
                Activity a = getActivity();
                if (a == null || a.isFinishing()) return;
                if (ExamGuardAccessibilityService.isEnabled(getContext())) return;
                /* 无无障碍时退化为窗口失焦兜底：浮窗/小窗出现并抢占焦点时上报，由服务端按小窗违规计数 */
                JSObject data = new JSObject();
                data.put("type", "window_blur");
                data.put("source", "window_focus");
                notifyListeners("examGuard", data);
            }
        };
        MAIN_HANDLER.postDelayed(pendingFocusLoss, FOCUS_LOSS_CONFIRM_MS);
    }

    private void onAppMultiWindowChanged(boolean inMulti, String detail) {
        if (!examGuardActive) return;
        JSObject data = new JSObject();
        data.put("type", inMulti ? "multi_window" : "multi_window_end");
        data.put("source", "app_multi_window");
        data.put("detail", detail == null ? "" : detail);
        notifyListeners("examGuard", data);
    }

    private void cancelPendingFocusLoss() {
        if (pendingFocusLoss != null) {
            MAIN_HANDLER.removeCallbacks(pendingFocusLoss);
            pendingFocusLoss = null;
        }
    }

    private boolean hasActivityWindowFocus() {
        Activity a = getActivity();
        return a != null && a.hasWindowFocus();
    }

    private boolean isActivityMultiWindow() {
        Activity a = getActivity();
        if (a == null || Build.VERSION.SDK_INT < 24) return false;
        try {
            return a.isInMultiWindowMode();
        } catch (Exception e) {
            return false;
        }
    }

    @PluginMethod
    public void info(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("platform", "android");
        try {
            PackageInfo pi = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            ret.put("versionName", pi.versionName == null ? "" : pi.versionName);
            long code = Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : (long) pi.versionCode;
            ret.put("buildCode", code);
        } catch (Exception e) {
            ret.put("versionName", "");
            ret.put("buildCode", 0);
        }
        call.resolve(ret);
    }

    @PluginMethod
    public void secureGet(PluginCall call) {
        JSObject ret = new JSObject();
        String key = call.getString("key", "");
        if (key == null || key.isEmpty()) {
            ret.put("value", "");
            call.resolve(ret);
            return;
        }
        String stored = prefs().getString(storageKey(key), null);
        ret.put("value", stored == null ? "" : unseal(stored));
        call.resolve(ret);
    }

    @PluginMethod
    public void secureSet(PluginCall call) {
        JSObject ret = new JSObject();
        String key = call.getString("key", "");
        String value = call.getString("value", "");
        if (key == null || key.isEmpty() || value == null) {
            ret.put("ok", false);
            call.resolve(ret);
            return;
        }
        boolean ok = prefs().edit().putString(storageKey(key), seal(value)).commit();
        ret.put("ok", ok);
        call.resolve(ret);
    }

    @PluginMethod
    public void secureRemove(PluginCall call) {
        JSObject ret = new JSObject();
        String key = call.getString("key", "");
        if (key == null || key.isEmpty()) {
            ret.put("ok", true);
            call.resolve(ret);
            return;
        }
        boolean ok = prefs().edit().remove(storageKey(key)).commit();
        ret.put("ok", ok);
        call.resolve(ret);
    }

    @PluginMethod
    public void openExternal(PluginCall call) {
        String url = call.getString("url", "");
        try {
            Uri uri = Uri.parse(url == null ? "" : url);
            String scheme = uri.getScheme();
            if (scheme == null || !(scheme.equalsIgnoreCase("http") || scheme.equalsIgnoreCase("https"))) {
                call.reject("仅支持 http/https 地址");
                return;
            }
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? "无法打开外部链接" : e.getMessage());
        }
    }

    @PluginMethod
    public void exit(PluginCall call) {
        Activity activity = getActivity();
        if (activity != null) {
            activity.runOnUiThread(activity::finish);
        }
        call.resolve();
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        pluginResumed = true;
        windowFocused = hasActivityWindowFocus();
        JSObject data = new JSObject();
        data.put("visible", true);
        notifyListeners("visibility", data);
    }

    @Override
    protected void handleOnPause() {
        pluginResumed = false;
        cancelPendingFocusLoss();
        super.handleOnPause();
        JSObject data = new JSObject();
        data.put("visible", false);
        notifyListeners("visibility", data);
    }

    /* ---------------- 跨端兼容：文件保存 / 系统打印 / 剪贴板 ---------------- */

    /**
     * 保存文本/二进制文件（前端经 base64 传入）。
     * - Android 10+：写入系统「下载」目录（Download/桂警智慧考试/），相册/文件管理器可直接看到，无需存储权限；
     * - Android 7~9：写入应用专属下载目录并调起系统分享面板，由用户「保存到文件」或发送给其它应用。
     * 解决 WebView 不支持 blob a[download] 导致前端导出（CSV 报告 / 试卷 HTML / Word）无反应的问题。
     */
    @PluginMethod
    public void saveFile(PluginCall call) {
        String filename = call.getString("filename", "download.txt");
        String mime = call.getString("mime", "application/octet-stream");
        String b64 = call.getString("base64", "");
        if (filename == null || filename.trim().isEmpty()) filename = "download.txt";
        filename = filename.trim().replaceAll("[\\\\/:*?\"<>|\\r\\n]", "_");
        if (mime == null || mime.trim().isEmpty()) mime = "application/octet-stream";
        final String plainMime = mime.split(";")[0].trim();
        try {
            final byte[] data = Base64.decode(b64 == null ? "" : b64, Base64.DEFAULT);
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, filename);
                values.put(MediaStore.Downloads.MIME_TYPE, plainMime);
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/桂警智慧考试");
                values.put(MediaStore.Downloads.IS_PENDING, 1);
                Uri uri = getContext().getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) throw new Exception("无法创建下载文件");
                OutputStream os = getContext().getContentResolver().openOutputStream(uri);
                if (os == null) throw new Exception("无法写入下载文件");
                try {
                    os.write(data);
                    os.flush();
                } finally {
                    os.close();
                }
                values.clear();
                values.put(MediaStore.Downloads.IS_PENDING, 0);
                getContext().getContentResolver().update(uri, values, null, null);
                final String savedPath = "下载/桂警智慧考试/" + filename;
                toast("已保存到 " + savedPath);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("path", savedPath);
                call.resolve(ret);
            } else {
                File dir = getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                if (dir == null) dir = new File(getContext().getFilesDir(), "downloads");
                if (!dir.exists() && !dir.mkdirs()) throw new Exception("无法创建下载目录");
                File out = new File(dir, filename);
                FileOutputStream fos = new FileOutputStream(out);
                try {
                    fos.write(data);
                    fos.flush();
                } finally {
                    fos.close();
                }
                toast("文件已生成，请在分享面板中保存或发送");
                shareFile(out, plainMime);
                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("path", out.getAbsolutePath());
                call.resolve(ret);
            }
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? "保存文件失败" : e.getMessage());
        }
    }

    /**
     * 调起系统打印服务（Android 4.4+ 系统打印框架，支持「另存为 PDF」与已配置的打印机）。
     * 替代 WebView 内不可用的 window.open 打印。
     */
    @PluginMethod
    public void printHtml(PluginCall call) {
        final String html = call.getString("html", "");
        final String title = call.getString("title", "文档");
        if (html == null || html.trim().isEmpty()) {
            call.reject("没有可打印的内容");
            return;
        }
        final Activity activity = getActivity();
        if (activity == null) {
            call.reject("当前页面不可用");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                WebView webView = new WebView(activity);
                webView.getSettings().setJavaScriptEnabled(false);
                webView.setWebViewClient(new WebViewClient() {
                    @Override
                    public void onPageFinished(WebView view, String url) {
                        try {
                            String job = (title == null || title.trim().isEmpty()) ? "文档" : title.trim();
                            PrintManager pm = (PrintManager) activity.getSystemService(Context.PRINT_SERVICE);
                            if (pm == null) throw new Exception("打印服务不可用");
                            PrintDocumentAdapter adapter = view.createPrintDocumentAdapter(job);
                            pm.print(job, adapter, new PrintAttributes.Builder().build());
                            JSObject ret = new JSObject();
                            ret.put("ok", true);
                            call.resolve(ret);
                        } catch (Exception e) {
                            call.reject(e.getMessage() == null ? "调起打印失败" : e.getMessage());
                        }
                    }
                });
                printWebView = webView;
                webView.loadDataWithBaseURL(null, html, "text/html", "UTF-8", null);
            } catch (Exception e) {
                call.reject(e.getMessage() == null ? "调起打印失败" : e.getMessage());
            }
        });
    }

    /** 写入系统剪贴板（navigator.clipboard 在部分 WebView / 非安全上下文下不可用） */
    @PluginMethod
    public void copyText(PluginCall call) {
        String text = call.getString("text", "");
        try {
            ClipboardManager cm = (ClipboardManager) getContext().getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm == null) {
                call.reject("剪贴板不可用");
                return;
            }
            cm.setPrimaryClip(ClipData.newPlainText("yj", text == null ? "" : text));
            JSObject ret = new JSObject();
            ret.put("ok", true);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject(e.getMessage() == null ? "复制失败" : e.getMessage());
        }
    }

    private void toast(final String message) {
        final Activity activity = getActivity();
        if (activity == null) return;
        activity.runOnUiThread(() -> {
            try {
                Toast.makeText(activity, message, Toast.LENGTH_LONG).show();
            } catch (Exception ignored) {
                /* 页面已销毁时忽略 */
            }
        });
    }

    private void shareFile(final File file, final String mime) {
        final Activity activity = getActivity();
        if (activity == null) return;
        activity.runOnUiThread(() -> {
            try {
                Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".fileprovider", file);
                Intent it = new Intent(Intent.ACTION_SEND);
                it.setType(mime);
                it.putExtra(Intent.EXTRA_STREAM, uri);
                it.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                activity.startActivity(Intent.createChooser(it, "保存或分享文件"));
            } catch (Exception ignored) {
                /* 分享面板无法调起时文件仍保留在应用目录 */
            }
        });
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static String storageKey(String key) {
        return "v_" + key;
    }

    private String seal(String plain) {
        if (plain == null) return "";
        try {
            if (Build.VERSION.SDK_INT >= 23) {
                SecretKey key = getOrCreateKey();
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.ENCRYPT_MODE, key);
                byte[] iv = cipher.getIV();
                byte[] cipherText = cipher.doFinal(plain.getBytes(StandardCharsets.UTF_8));
                String b64 = Base64.encodeToString(iv, Base64.NO_WRAP) + ":" + Base64.encodeToString(cipherText, Base64.NO_WRAP);
                return PREFIX_KEYSTORE + b64;
            }
        } catch (Exception ignored) {
            /* 个别设备 Keystore 不可用时退回私有目录存储，保证刷新令牌仍可恢复会话 */
        }
        return PREFIX_PLAIN + Base64.encodeToString(plain.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
    }

    private String unseal(String stored) {
        if (stored == null || stored.isEmpty()) return "";
        try {
            if (stored.startsWith(PREFIX_KEYSTORE)) {
                String[] parts = stored.substring(PREFIX_KEYSTORE.length()).split(":");
                if (parts.length != 2) return "";
                byte[] iv = Base64.decode(parts[0], Base64.NO_WRAP);
                byte[] cipherText = Base64.decode(parts[1], Base64.NO_WRAP);
                SecretKey key = getOrCreateKey();
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, iv));
                byte[] plain = cipher.doFinal(cipherText);
                return new String(plain, StandardCharsets.UTF_8);
            }
            if (stored.startsWith(PREFIX_PLAIN)) {
                byte[] plain = Base64.decode(stored.substring(PREFIX_PLAIN.length()), Base64.NO_WRAP);
                return new String(plain, StandardCharsets.UTF_8);
            }
        } catch (Exception ignored) {
            return "";
        }
        return "";
    }

    private SecretKey getOrCreateKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (!ks.containsAlias(KEY_ALIAS)) {
            KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
            KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                    KEY_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
            )
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .build();
            kg.init(spec);
            kg.generateKey();
        }
        return (SecretKey) ks.getKey(KEY_ALIAS, null);
    }
}
