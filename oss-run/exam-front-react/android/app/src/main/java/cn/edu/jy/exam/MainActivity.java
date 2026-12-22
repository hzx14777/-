package cn.edu.jy.exam;

import android.content.res.Configuration;
import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        /* 原生薄桥（安全存储 / 版本信息 / 外部浏览器 / 退出 / 前后台事件 / 防小窗守护）：须在 super.onCreate 前注册 */
        registerPlugin(YjNativePlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onResume() {
        super.onResume();
        YjNativePlugin.dispatchResumed(true);
    }

    @Override
    public void onPause() {
        YjNativePlugin.dispatchResumed(false);
        super.onPause();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        /* 考试防作弊：答题页保持前台但被其他应用悬浮小窗抢占焦点时，交由 YjNativePlugin 判定上报 */
        YjNativePlugin.dispatchWindowFocus(hasFocus);
    }

    @Override
    public void onMultiWindowModeChanged(boolean isInMultiWindowMode, Configuration newConfig) {
        super.onMultiWindowModeChanged(isInMultiWindowMode, newConfig);
        /* 本应用进入分屏 / 自由窗口（小窗）模式 */
        YjNativePlugin.dispatchMultiWindow(isInMultiWindowMode, "split_or_freeform");
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        /* 本应用进入画中画模式 */
        YjNativePlugin.dispatchMultiWindow(isInPictureInPictureMode, "picture_in_picture");
    }
}
