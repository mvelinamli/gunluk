import Foundation
import Speech

/// macOS Electron için cihaz-üstü Türkçe konuşma tanıma yardımcısı.
/// Yalnızca `supportsOnDeviceRecognition == true` ve `requiresOnDeviceRecognition = true`
/// kullanır; buluta asla ses göndermez.

func emit(_ obj: [String: Any]) -> Never {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       let text = String(data: data, encoding: .utf8) {
        FileHandle.standardOutput.write(Data((text + "\n").utf8))
    }
    exit(0)
}

func authStatusString(_ status: SFSpeechRecognizerAuthorizationStatus) -> String {
    switch status {
    case .authorized: return "authorized"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "notDetermined"
    @unknown default: return "unknown"
    }
}

func fileExtension(for mimeType: String?) -> String {
    let base = (mimeType ?? "audio/wav").lowercased().split(separator: ";").first.map(String.init) ?? "audio/wav"
    switch base {
    case "audio/mp4", "audio/aac", "audio/m4a": return "m4a"
    case "audio/mpeg": return "mp3"
    case "audio/ogg": return "ogg"
    case "audio/webm": return "webm"
    default: return "wav"
    }
}

let inputData = FileHandle.standardInput.readDataToEndOfFile()
guard let req = (try? JSONSerialization.jsonObject(with: inputData)) as? [String: Any],
      let opName = req["op"] as? String else {
    emit(["ok": false, "errorCode": "STT_FAILED", "error": "Geçersiz JSON komutu."])
}

let localeId = (req["locale"] as? String) ?? "tr-TR"
let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeId))

switch opName {
case "checkCapability":
    let available = recognizer?.isAvailable ?? false
    let onDevice = recognizer?.supportsOnDeviceRecognition ?? false
    emit([
        "ok": true,
        "available": available && onDevice,
        "onDeviceSupported": onDevice,
        "authorizationStatus": authStatusString(SFSpeechRecognizer.authorizationStatus()),
        "engine": "macos-sfspeech-ondevice",
        "locale": localeId,
    ])

case "transcribe":
    guard let audioBase64 = req["audioBase64"] as? String,
          let audioData = Data(base64Encoded: audioBase64) else {
        emit(["ok": false, "errorCode": "STT_FAILED", "error": "Geçersiz ses verisi."])
    }
    guard let recognizer = recognizer, recognizer.isAvailable, recognizer.supportsOnDeviceRecognition else {
        emit([
            "ok": false,
            "errorCode": "STT_UNAVAILABLE",
            "error": "Bu Mac'te çevrimdışı Türkçe konuşma tanıma desteklenmiyor.",
        ])
    }

    SFSpeechRecognizer.requestAuthorization { status in
        guard status == .authorized else {
            emit(["ok": false, "errorCode": "PERMISSION_DENIED", "error": "Konuşma tanıma izni verilmedi."])
        }
        let ext = fileExtension(for: req["mimeType"] as? String)
        let tempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("gunluk-mac-stt-\(UUID().uuidString).\(ext)")
        do {
            try audioData.write(to: tempURL, options: .atomic)
        } catch {
            emit(["ok": false, "errorCode": "STT_FAILED", "error": "Geçici ses dosyası yazılamadı."])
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
                emit(["ok": false, "errorCode": "STT_FAILED", "error": error.localizedDescription])
            }
            if let result = result, result.isFinal {
                finished = true
                try? FileManager.default.removeItem(at: tempURL)
                emit([
                    "ok": true,
                    "text": result.bestTranscription.formattedString,
                    "engine": "macos-sfspeech-ondevice",
                    "locale": localeId,
                ])
            }
        }
    }
    dispatchMain()

default:
    emit(["ok": false, "errorCode": "STT_FAILED", "error": "Bilinmeyen işlem: \(opName)"])
}
