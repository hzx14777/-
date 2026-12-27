import Foundation
import UIKit
import Security
import Capacitor

/**
 * iOS 原生薄桥（对应 src/native/bridge.ts 契约 v1，与 Android YjNativePlugin 方法一一对应）
 *
 * 能力：
 *  - info：版本名 / buildCode
 *  - secureGet / secureSet / secureRemove：刷新令牌写入系统 Keychain（应用重启后仍保持登录态）
 *  - openExternal：仅 http/https，用系统浏览器打开
 *  - saveFile：文件写入临时目录并弹出系统分享面板（可「存储到文件」/ AirDrop / 发给好友）
 *  - printHtml：UIPrintInteractionController（AirPrint 面板，可输出 PDF）
 *  - copyText：写入系统剪贴板
 *  - visibility：前后台切换事件（防作弊切屏监测，与 Android 行为一致）
 *  - openUrl：SSO 回调自定义 scheme 回跳（AppDelegate 转发通知）
 *  - examGuard*：iOS 系统不开放悬浮窗 / 无障碍窗口检测，返回 supported=false，前端自动隐藏防小窗引导，
 *                切屏监测仍由 visibility + WebView 失焦事件兜底
 */
@objc(YjNativePlugin)
public class YjNativePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "YjNativePlugin"
    public let jsName = "YjNative"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "info", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "secureGet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "secureSet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "secureRemove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openExternal", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "exit", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveFile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "printHtml", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "copyText", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startExamGuard", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopExamGuard", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "examGuardStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openAccessibilitySettings", returnType: CAPPluginReturnPromise)
    ]

    private let keychainService = "cn.edu.jy.exam.yjnative"
    private static let openUrlNotification = Notification.Name("yjOpenUrl")

    override public func load() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(onResignActive),
            name: UIApplication.willResignActiveNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(onBecomeActive),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(onOpenUrlNotification(_:)),
            name: YjNativePlugin.openUrlNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    @objc private func onResignActive() {
        notifyListeners("visibility", data: ["visible": false])
    }

    @objc private func onBecomeActive() {
        notifyListeners("visibility", data: ["visible": true])
    }

    @objc private func onOpenUrlNotification(_ notification: Notification) {
        guard let url = notification.object as? String, !url.isEmpty else { return }
        notifyListeners("openUrl", data: ["url": url])
    }

    /* ---------------- 基础信息 ---------------- */

    @objc func info(_ call: CAPPluginCall) {
        var versionName = ""
        var buildCode = 0
        if let dict = Bundle.main.infoDictionary {
            versionName = dict["CFBundleShortVersionString"] as? String ?? ""
            if let build = dict["CFBundleVersion"] as? String {
                buildCode = Int(build) ?? 0
            }
        }
        call.resolve([
            "platform": "ios",
            "versionName": versionName,
            "buildCode": buildCode
        ])
    }

    /* ---------------- Keychain 安全存储 ---------------- */

    private func keychainQuery(_ key: String) -> [String: Any] {
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: key
        ]
    }

    @objc func secureGet(_ call: CAPPluginCall) {
        let key = call.getString("key") ?? ""
        if key.isEmpty {
            call.resolve(["value": ""])
            return
        }
        var query = keychainQuery(key)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecSuccess, let data = item as? Data, let value = String(data: data, encoding: .utf8) {
            call.resolve(["value": value])
        } else {
            call.resolve(["value": ""])
        }
    }

    @objc func secureSet(_ call: CAPPluginCall) {
        let key = call.getString("key") ?? ""
        let value = call.getString("value") ?? ""
        if key.isEmpty {
            call.resolve(["ok": false])
            return
        }
        let data = Data(value.utf8)
        let query = keychainQuery(key)
        let updateAttrs: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        let status = SecItemUpdate(query as CFDictionary, updateAttrs as CFDictionary)
        if status == errSecItemNotFound {
            var add = query
            add[kSecValueData as String] = data
            add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let addStatus = SecItemAdd(add as CFDictionary, nil)
            call.resolve(["ok": addStatus == errSecSuccess])
        } else {
            call.resolve(["ok": status == errSecSuccess])
        }
    }

    @objc func secureRemove(_ call: CAPPluginCall) {
        let key = call.getString("key") ?? ""
        if key.isEmpty {
            call.resolve(["ok": true])
            return
        }
        let status = SecItemDelete(keychainQuery(key) as CFDictionary)
        call.resolve(["ok": status == errSecSuccess || status == errSecItemNotFound])
    }

    /* ---------------- 外部浏览器 / 退出 ---------------- */

    @objc func openExternal(_ call: CAPPluginCall) {
        let raw = call.getString("url") ?? ""
        guard let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            call.reject("仅支持 http/https 地址")
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:]) { ok in
                call.resolve(["ok": ok])
            }
        }
    }

    /**
     * iOS 不允许应用主动退出（App Store 审核会拒），这里只做空操作；
     * 返回键 / 退出入口由页面内导航兜底。
     */
    @objc func exit(_ call: CAPPluginCall) {
        call.resolve(["ok": true])
    }

    /* ---------------- 文件保存 / 打印 / 剪贴板 ---------------- */

    @objc func saveFile(_ call: CAPPluginCall) {
        let rawName = call.getString("filename") ?? "download.txt"
        let base64 = call.getString("base64") ?? ""
        guard let data = Data(base64Encoded: base64, options: .ignoreUnknownCharacters), !data.isEmpty else {
            call.reject("文件内容为空")
            return
        }
        let cleaned = rawName
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: ":", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
        let filename = cleaned.isEmpty ? "download.txt" : cleaned
        let fileURL = FileManager.default.temporaryDirectory.appendingPathComponent(filename)
        do {
            try data.write(to: fileURL, options: .atomic)
        } catch {
            call.reject("写入文件失败")
            return
        }
        DispatchQueue.main.async {
            guard let vc = self.bridge?.viewController else {
                call.reject("当前页面不可用")
                return
            }
            let activity = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
            if let popover = activity.popoverPresentationController {
                popover.sourceView = vc.view
                popover.sourceRect = CGRect(x: vc.view.bounds.midX, y: vc.view.bounds.midY, width: 0, height: 0)
                popover.permittedArrowDirections = []
            }
            vc.present(activity, animated: true) {
                call.resolve(["ok": true, "path": fileURL.lastPathComponent])
            }
        }
    }

    @objc func printHtml(_ call: CAPPluginCall) {
        let html = call.getString("html") ?? ""
        let title = call.getString("title") ?? "文档"
        if html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            call.reject("没有可打印的内容")
            return
        }
        DispatchQueue.main.async {
            let printInfo = UIPrintInfo(dictionary: nil)
            printInfo.jobName = title.isEmpty ? "文档" : title
            printInfo.outputType = .general

            let controller = UIPrintInteractionController.shared
            controller.printInfo = printInfo
            controller.printFormatter = UIMarkupTextPrintFormatter(markupText: html)

            let completion: UIPrintInteractionController.CompletionHandler = { _, completed, error in
                if let error = error {
                    call.reject(error.localizedDescription)
                } else {
                    call.resolve(["ok": completed])
                }
            }
            if let vc = self.bridge?.viewController, UIDevice.current.userInterfaceIdiom == .pad {
                controller.present(from: vc.view.bounds, in: vc.view, animated: true, completionHandler: completion)
            } else {
                controller.present(animated: true, completionHandler: completion)
            }
        }
    }

    @objc func copyText(_ call: CAPPluginCall) {
        let text = call.getString("text") ?? ""
        DispatchQueue.main.async {
            UIPasteboard.general.string = text
            call.resolve(["ok": true])
        }
    }

    /* ---------------- 考试防作弊（iOS 能力降级） ---------------- */

    @objc func startExamGuard(_ call: CAPPluginCall) {
        call.resolve([
            "ok": true,
            "supported": false,
            "active": false,
            "accessibility": false,
            "appMultiWindow": false
        ])
    }

    @objc func stopExamGuard(_ call: CAPPluginCall) {
        call.resolve(["ok": true])
    }

    @objc func examGuardStatus(_ call: CAPPluginCall) {
        call.resolve([
            "supported": false,
            "active": false,
            "accessibility": false,
            "appMultiWindow": false
        ])
    }

    @objc func openAccessibilitySettings(_ call: CAPPluginCall) {
        call.resolve(["ok": false])
    }
}
