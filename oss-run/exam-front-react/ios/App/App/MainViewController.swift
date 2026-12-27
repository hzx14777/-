import UIKit
import Capacitor

/**
 * 自定义桥接控制器：注册本地原生插件 YjNativePlugin（与 Android YjNativePlugin 同一套 JS 契约）。
 * 对应 Main.storyboard 中根控制器的 customClass（MainViewController，customModule=App）。
 */
class MainViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(YjNativePlugin())
    }
}
