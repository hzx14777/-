package cn.edu.jy.exam;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Rect;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.DisplayMetrics;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityManager;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.util.List;

/**
 * 考试防作弊 · 防小窗守护（无障碍服务）
 *
 * 职责：
 * 1. 仅在答题页调用 startExamGuard 后（guardActive=true）工作，考试结束或离开答题页立即停用；
 * 2. 监听窗口变化，识别「其他应用的悬浮小窗 / 悬浮窗 / 画中画 / 非全屏自由窗口」；
 * 3. 识别到处于焦点的小窗时，执行系统全局返回（GLOBAL_ACTION_BACK）把该小窗关闭（返回键由小窗消费，
 *    不会作用到本应用；仅在确认焦点在小窗上时才发送，避免误退本应用）；
 * 4. 每轮小窗出现只向 JS 上报一次（含是否已成功关闭），由前端与题库服务端做「首次警告、第二次自动交卷」判定。
 *
 * 说明：本服务不读取输入内容、不保存任何文本，仅读取窗口类型 / 包名 / 是否处于焦点用于识别小窗。
 */
public class ExamGuardAccessibilityService extends AccessibilityService {
    private static final int MAX_BACK_ATTEMPTS = 2;
    private static final long BACK_VERIFY_DELAY_MS = 380L;
    private static final long EVALUATE_DELAY_MS = 60L;

    private static volatile boolean guardActive = false;
    private static volatile ExamGuardAccessibilityService instance;

    private final Handler handler = new Handler(Looper.getMainLooper());

    /* 一轮小窗事件的状态（从出现到消失为一轮，只上报一次） */
    private boolean episodeActive = false;
    private boolean episodeReported = false;
    private int episodeWindowId = -1;
    private String episodePackage = "";
    private int backAttempts = 0;

    private final Runnable evaluateRunnable = new Runnable() {
        @Override
        public void run() {
            evaluate();
        }
    };

    private final Runnable verifyRunnable = new Runnable() {
        @Override
        public void run() {
            verifyAfterBack();
        }
    };

    /** 答题页进入 / 离开时由原生插件调用 */
    public static void setGuardActive(boolean active) {
        guardActive = active;
        ExamGuardAccessibilityService s = instance;
        if (s == null) return;
        if (active) {
            s.scheduleEvaluate(0);
        } else {
            s.handler.removeCallbacks(s.evaluateRunnable);
            s.handler.removeCallbacks(s.verifyRunnable);
            s.resetEpisode();
        }
    }

    public static boolean isGuardActive() {
        return guardActive;
    }

    /** 当前系统是否已启用本无障碍服务（用户需在系统设置中开启「防小窗守护」） */
    public static boolean isEnabled(Context ctx) {
        if (ctx == null) return false;
        try {
            AccessibilityManager am = (AccessibilityManager) ctx.getSystemService(Context.ACCESSIBILITY_SERVICE);
            if (am == null || !am.isEnabled()) return false;
            List<AccessibilityServiceInfo> list = am.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_ALL_MASK);
            if (list == null) return false;
            ComponentName me = new ComponentName(ctx, ExamGuardAccessibilityService.class);
            for (AccessibilityServiceInfo info : list) {
                String id = info.getId();
                if (id == null) continue;
                ComponentName cn = ComponentName.unflattenFromString(id);
                if (me.equals(cn)) return true;
            }
        } catch (Exception ignored) {
            /* 查询失败按未启用处理 */
        }
        return false;
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
        try {
            AccessibilityServiceInfo info = getServiceInfo();
            if (info != null) {
                info.eventTypes = AccessibilityEvent.TYPE_WINDOWS_CHANGED | AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED;
                info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
                info.notificationTimeout = 100;
                setServiceInfo(info);
            }
        } catch (Exception ignored) {
            /* 使用 XML 配置兜底 */
        }
        YjNativePlugin.notifyGuardState(true);
        if (guardActive) scheduleEvaluate(0);
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (!guardActive || event == null) return;
        int type = event.getEventType();
        if (type == AccessibilityEvent.TYPE_WINDOWS_CHANGED || type == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            scheduleEvaluate(EVALUATE_DELAY_MS);
        }
    }

    @Override
    public void onInterrupt() {
        /* 无需处理 */
    }

    @Override
    public boolean onUnbind(Intent intent) {
        YjNativePlugin.notifyGuardState(false);
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        if (instance == this) instance = null;
        handler.removeCallbacksAndMessages(null);
        resetEpisode();
        YjNativePlugin.notifyGuardState(false);
        super.onDestroy();
    }

    private void scheduleEvaluate(long delayMs) {
        handler.removeCallbacks(evaluateRunnable);
        handler.postDelayed(evaluateRunnable, delayMs);
    }

    private void resetEpisode() {
        episodeActive = false;
        episodeReported = false;
        episodeWindowId = -1;
        episodePackage = "";
        backAttempts = 0;
    }

    /** 扫描当前可见窗口：无嫌疑窗口则结束本轮；发现新一轮怀嫌疑窗口则尝试关闭并上报 */
    private void evaluate() {
        if (!guardActive) return;
        /* 仅在本应用处于前台（或作答页被悬浮窗遮挡时仍处于 resumed）时判定小窗 */
        if (!YjNativePlugin.isGuardForeground()) return;
        /* 本应用自身进入分屏 / 自由小窗 / 画中画时，由多窗口事件单独上报，这里不再把相邻应用判为“小窗” */
        if (YjNativePlugin.isAppInMultiWindowState()) return;
        List<AccessibilityWindowInfo> windows;
        try {
            windows = getWindows();
        } catch (Exception e) {
            return;
        }
        if (windows == null) return;

        AccessibilityWindowInfo suspect = pickSuspect(windows);
        if (suspect == null) {
            if (episodeActive || episodeReported) resetEpisode();
            return;
        }

        int wid = suspect.getId();
        String pkg = packageOf(suspect);
        if (episodeActive && wid == episodeWindowId) {
            /* 同一轮：若此前因未聚焦未能关闭，等它成为焦点窗口时再关一次（不重复上报） */
            if (!episodeReported && backAttempts == 0 && isFocusedWindow(suspect)) {
                tryClose(suspect, pkg, wid);
            }
            return;
        }

        /* 新一轮小窗打开：重置状态并处理 */
        resetEpisode();
        episodeActive = true;
        episodeWindowId = wid;
        episodePackage = pkg == null ? "" : pkg;
        tryClose(suspect, pkg, wid);
    }

    private void tryClose(AccessibilityWindowInfo suspect, String pkg, int wid) {
        /*
         * 只有小窗自身处于焦点（active）时才发送返回键：
         * 返回键会交给当前焦点窗口消费，小窗消费后即被关闭；若本应用仍是焦点窗口，绝不能发送，
         * 否则会误触本应用的返回逻辑。
         */
        if (!YjNativePlugin.isGuardForeground()) {
            reportOverlay(pkg, false);
            return;
        }
        if (isFocusedWindow(suspect) && backAttempts < MAX_BACK_ATTEMPTS) {
            backAttempts += 1;
            boolean sent = false;
            try {
                sent = performGlobalAction(GLOBAL_ACTION_BACK);
            } catch (Exception ignored) {
                sent = false;
            }
            if (sent) {
                handler.removeCallbacks(verifyRunnable);
                handler.postDelayed(verifyRunnable, BACK_VERIFY_DELAY_MS);
                return;
            }
        }
        reportOverlay(pkg, false);
    }

    /** 发送返回键后复查：小窗消失视为已关闭；仍在且仍聚焦则再尝试一次，否则按未关闭上报 */
    private void verifyAfterBack() {
        if (!guardActive) return;
        AccessibilityWindowInfo again = findWindowById(episodeWindowId);
        if (again == null) {
            String pkg = episodePackage;
            boolean closed = true;
            reportOverlay(pkg, closed);
            resetEpisode();
            return;
        }
        if (isFocusedWindow(again) && backAttempts < MAX_BACK_ATTEMPTS) {
            backAttempts += 1;
            boolean sent = false;
            try {
                sent = performGlobalAction(GLOBAL_ACTION_BACK);
            } catch (Exception ignored) {
                sent = false;
            }
            if (sent) {
                handler.removeCallbacks(verifyRunnable);
                handler.postDelayed(verifyRunnable, BACK_VERIFY_DELAY_MS);
                return;
            }
        }
        reportOverlay(episodePackage, false);
        /* 本轮保持 active/reported，直到小窗消失后由 evaluate() 结束本轮 */
    }

    private void reportOverlay(String pkg, boolean closed) {
        if (episodeReported) return;
        episodeReported = true;
        YjNativePlugin.notifyFloatingWindow("accessibility", pkg == null ? "" : pkg, closed);
    }

    private AccessibilityWindowInfo findWindowById(int wid) {
        try {
            List<AccessibilityWindowInfo> ws = getWindows();
            if (ws == null) return null;
            for (AccessibilityWindowInfo w : ws) {
                if (w != null && w.getId() == wid) return w;
            }
        } catch (Exception ignored) {
            /* 查询失败视为已消失 */
        }
        return null;
    }

    private static boolean isFocusedWindow(AccessibilityWindowInfo w) {
        if (w == null) return false;
        try {
            return w.isActive() || w.isFocused();
        } catch (Exception e) {
            return false;
        }
    }

    /** 选择最可疑的窗口：优先当前焦点窗口，其次层级最高的窗口 */
    private AccessibilityWindowInfo pickSuspect(List<AccessibilityWindowInfo> windows) {
        AccessibilityWindowInfo best = null;
        long bestScore = Long.MIN_VALUE;
        for (AccessibilityWindowInfo w : windows) {
            if (w == null) continue;
            try {
                if (!isSuspectWindow(w)) continue;
                long score = (long) w.getLayer() + (isFocusedWindow(w) ? 100000L : 0L);
                if (score > bestScore) {
                    bestScore = score;
                    best = w;
                }
            } catch (Exception ignored) {
                /* 单个窗口读取异常不影响其余窗口判断 */
            }
        }
        return best;
    }

    private boolean isSuspectWindow(AccessibilityWindowInfo w) {
        int type = w.getType();
        /* 输入法、无障碍自身浮层、分屏分隔条、放大镜浮层不是作弊小窗 */
        if (type == AccessibilityWindowInfo.TYPE_INPUT_METHOD
                || type == AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY
                || type == AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER
                || type == AccessibilityWindowInfo.TYPE_MAGNIFICATION_OVERLAY) {
            return false;
        }
        String pkg = packageOf(w);
        if (pkg == null || pkg.isEmpty()) return false;
        /* 本应用自己的窗口（考试页面）不算小窗 */
        if (pkg.equals(getPackageName())) return false;
        /* 系统界面窗口不算小窗（状态栏、导航栏、通知 shade、音量条等由 systemui 承载） */
        if (pkg.equals("com.android.systemui") || pkg.equals("android")) return false;

        /* 画中画窗口：直接判定为小窗 */
        if (w.isInPictureInPictureMode()) return true;

        /*
         * 其他应用的悬浮窗 / 小窗：AccessibilityWindowInfo 将其归为 TYPE_SYSTEM
         * （如抖音、微信的小窗、系统浮窗播放器）。非系统包名 + TYPE_SYSTEM 即视为悬浮小窗。
         */
        if (type == AccessibilityWindowInfo.TYPE_SYSTEM) return true;

        /* 其他应用的普通应用窗口（分屏 / 自由窗口小窗）：仅当明显小于整屏时视为小窗 */
        if (type == AccessibilityWindowInfo.TYPE_APPLICATION) {
            Rect bounds = new Rect();
            w.getBoundsInScreen(bounds);
            DisplayMetrics dm = getResources().getDisplayMetrics();
            int sw = dm.widthPixels;
            int sh = dm.heightPixels;
            if (sw <= 0 || sh <= 0 || bounds.isEmpty()) return false;
            boolean coversWidth = bounds.width() >= sw * 0.92f;
            boolean coversHeight = bounds.height() >= sh * 0.92f;
            return !(coversWidth && coversHeight);
        }
        return false;
    }

    /** 读取窗口所属应用包名（仅用于区分自有窗口 / 系统窗口 / 其他应用小窗） */
    private static String packageOf(AccessibilityWindowInfo w) {
        if (w == null) return "";
        AccessibilityNodeInfo root = null;
        try {
            root = w.getRoot();
            if (root == null) return "";
            CharSequence p = root.getPackageName();
            return p == null ? "" : p.toString();
        } catch (Exception e) {
            return "";
        } finally {
            if (root != null) {
                try {
                    root.recycle();
                } catch (Exception ignored) {
                    /* 新版本无需手动回收 */
                }
            }
        }
    }
}
