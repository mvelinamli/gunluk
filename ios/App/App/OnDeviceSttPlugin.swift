import Foundation
import Speech
import Capacitor

/// iOS cihaz-üstü Türkçe konuşma tanıma eklentisi.
/// Yalnızca `supportsOnDeviceRecognition == true` olduğunda ve `requiresOnDeviceRecognition = true`
/// ile çalışır; ses asla Apple sunucularına veya başka bir bulut hizmetine gönderilmez.
@objc(OnDeviceSttPlugin)
public class OnDeviceSttPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "OnDeviceSttPlugin"
    public let jsName = "OnDeviceStt"
    public let pluginMethods: [CAPPluginMethod] = {
        var methods: [CAPPluginMethod] = [
            CAPPluginMethod(name: "checkCapability", returnType: CAPPluginReturnPromise),
            CAPPluginMethod(name: "transcribe", returnType: CAPPluginReturnPromise),
        ]
        #if DEBUG
        methods.append(CAPPluginMethod(name: "runOnDeviceDiagnostic", returnType: CAPPluginReturnPromise))
        #endif
        return methods
    }()

    private func authStatusString(_ status: SFSpeechRecognizerAuthorizationStatus) -> String {
        switch status {
        case .authorized: return "authorized"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "notDetermined"
        @unknown default: return "unknown"
        }
    }

    private func fileExtension(for mimeType: stringOrNil) -> String {
        let base = (mimeType ?? "audio/wav").lowercased().split(separator: ";").first.map(String.init) ?? "audio/wav"
        switch base {
        case "audio/mp4", "audio/aac", "audio/m4a": return "m4a"
        case "audio/mpeg": return "mp3"
        case "audio/ogg": return "ogg"
        case "audio/webm": return "webm"
        default: return "wav"
        }
    }

    typealias stringOrNil = String?

    @objc func checkCapability(_ call: CAPPluginCall) {
        let localeId = call.getString("locale") ?? "tr-TR"
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId))
        let available = recognizer?.isAvailable ?? false
        let onDevice = recognizer?.supportsOnDeviceRecognition ?? false
        let auth = authStatusString(SFSpeechRecognizer.authorizationStatus())
        call.resolve([
            "available": available && onDevice,
            "onDeviceSupported": onDevice,
            "authorizationStatus": auth,
            "engine": "ios-sfspeech-ondevice",
            "locale": localeId,
        ])
    }

    @objc func transcribe(_ call: CAPPluginCall) {
        let localeId = call.getString("locale") ?? "tr-TR"
        guard let audioBase64 = call.getString("audioBase64"),
              let audioData = Data(base64Encoded: audioBase64) else {
            call.reject("STT_FAILED: Geçersiz ses verisi.", "STT_FAILED")
            return
        }
        let mimeType = call.getString("mimeType")

        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId)),
              recognizer.isAvailable,
              recognizer.supportsOnDeviceRecognition else {
            call.reject("STT_UNAVAILABLE: Bu cihazda çevrimdışı Türkçe konuşma tanıma desteklenmiyor.", "STT_UNAVAILABLE")
            return
        }

        SFSpeechRecognizer.requestAuthorization { status in
            guard status == .authorized else {
                call.reject("PERMISSION_DENIED: Konuşma tanıma izni verilmedi.", "PERMISSION_DENIED")
                return
            }

            let ext = self.fileExtension(for: mimeType)
            let tempURL = FileManager.default.temporaryDirectory
                .appendingPathComponent("gunluk-stt-\(UUID().uuidString).\(ext)")

            do {
                try audioData.write(to: tempURL, options: [.atomic, .completeFileProtection])
            } catch {
                call.reject("STT_FAILED: Geçici ses dosyası yazılamadı.", "STT_FAILED", error)
                return
            }

            let request = SFSpeechURLRecognitionRequest(url: tempURL)
            request.requiresOnDeviceRecognition = true
            request.shouldReportPartialResults = false

            var finished = false
            recognizer.recognitionTask(with: request) { result, error in
                if finished { return }
                if let error = error {
                    finished = true
                    try? FileManager.default.removeItem(at: tempURL)
                    call.reject("STT_FAILED: \(error.localizedDescription)", "STT_FAILED", error)
                    return
                }
                if let result = result, result.isFinal {
                    finished = true
                    try? FileManager.default.removeItem(at: tempURL)
                    call.resolve([
                        "text": result.bestTranscription.formattedString,
                        "engine": "ios-sfspeech-ondevice",
                        "locale": localeId,
                    ])
                }
            }
        }
    }

    #if DEBUG
    /// Yalnızca iOS DebugTest derlemeleri için mikrofonsuz, cihaz-üstü tr-TR STT tanı girişi.
    /// Release/üretim derlemelerine dahil edilmez; bulut fallback ve model indirme yapmaz.
    @objc func runOnDeviceDiagnostic(_ call: CAPPluginCall) {
        let isTestBundle = (Bundle.main.infoDictionary?["GunlukTestMode"] as? Bool) == true
            || Bundle.main.bundleIdentifier == "com.gunluk.mobile.test"
        guard isTestBundle else {
            call.reject("DIAGNOSTIC_DISABLED: Tanı modu yalnızca Günlük Test derlemesinde etkindir.", "DIAGNOSTIC_DISABLED")
            return
        }

        let localeId = call.getString("locale") ?? "tr-TR"
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId))
        let available = recognizer?.isAvailable ?? false
        let onDevice = recognizer?.supportsOnDeviceRecognition ?? false
        let auth = authStatusString(SFSpeechRecognizer.authorizationStatus())

        guard let recognizer = recognizer, available, onDevice else {
            call.resolve([
                "ok": true,
                "available": available,
                "onDeviceSupported": onDevice,
                "authorizationStatus": auth,
                "locale": localeId,
                "transcribed": false,
                "cloudFallbackUsed": false,
                "reason": "Bu iOS cihazda çevrimdışı \(localeId) konuşma tanıma desteklenmiyor veya dil paketi kurulu değil.",
            ])
            return
        }

        guard let audioBase64 = call.getString("audioBase64"),
              !audioBase64.isEmpty,
              let audioData = Data(base64Encoded: audioBase64) else {
            call.resolve([
                "ok": true,
                "available": true,
                "onDeviceSupported": true,
                "authorizationStatus": auth,
                "locale": localeId,
                "transcribed": false,
                "cloudFallbackUsed": false,
                "reason": "Cihaz-üstü \(localeId) hazır; sentetik ses verisi verilmediği için yalnızca yetenek kontrolü yapıldı.",
            ])
            return
        }

        let mimeType = call.getString("mimeType") ?? "audio/wav"
        SFSpeechRecognizer.requestAuthorization { status in
            guard status == .authorized else {
                call.resolve([
                    "ok": true,
                    "available": true,
                    "onDeviceSupported": true,
                    "authorizationStatus": self.authStatusString(status),
                    "locale": localeId,
                    "transcribed": false,
                    "cloudFallbackUsed": false,
                    "reason": "Konuşma tanıma izni verilmedi.",
                ])
                return
            }

            let ext = self.fileExtension(for: mimeType)
            let tempURL = FileManager.default.temporaryDirectory
                .appendingPathComponent("gunluk-diag-\(UUID().uuidString).\(ext)")
            do {
                try audioData.write(to: tempURL, options: [.atomic, .completeFileProtection])
            } catch {
                call.reject("STT_FAILED: Geçici tanı dosyası yazılamadı.", "STT_FAILED", error)
                return
            }

            let request = SFSpeechURLRecognitionRequest(url: tempURL)
            request.requiresOnDeviceRecognition = true
            request.shouldReportPartialResults = false

            var finished = false
            recognizer.recognitionTask(with: request) { result, error in
                if finished { return }
                if let error = error {
                    finished = true
                    try? FileManager.default.removeItem(at: tempURL)
                    call.resolve([
                        "ok": true,
                        "available": true,
                        "onDeviceSupported": true,
                        "authorizationStatus": "authorized",
                        "locale": localeId,
                        "transcribed": false,
                        "cloudFallbackUsed": false,
                        "reason": error.localizedDescription,
                    ])
                    return
                }
                if let result = result, result.isFinal {
                    finished = true
                    try? FileManager.default.removeItem(at: tempURL)
                    call.resolve([
                        "ok": true,
                        "available": true,
                        "onDeviceSupported": true,
                        "authorizationStatus": "authorized",
                        "locale": localeId,
                        "transcribed": true,
                        "text": result.bestTranscription.formattedString,
                        "cloudFallbackUsed": false,
                    ])
                }
            }
        }
    }
    #endif
}
