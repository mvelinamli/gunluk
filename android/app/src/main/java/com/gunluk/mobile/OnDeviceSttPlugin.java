package com.gunluk.mobile;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.util.Base64;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Android cihaz-üstü çevrimdışı Türkçe konuşma tanıma eklentisi.
 * Yalnızca Android 12+ (API 31+) `createOnDeviceSpeechRecognizer` ve Android 13+ (API 33+)
 * `EXTRA_AUDIO_SOURCE` ile ses dosyası üzerinden çevrimdışı tanıma yapar; bulut STT'ye düşmez.
 */
@CapacitorPlugin(name = "OnDeviceStt")
public class OnDeviceSttPlugin extends Plugin {

    @PluginMethod
    public void checkCapability(PluginCall call) {
        String locale = call.getString("locale", "tr-TR");
        boolean apiSupportsOnDevice = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S;
        boolean apiSupportsAudioSource = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU;
        boolean onDeviceAvailable =
            apiSupportsOnDevice && SpeechRecognizer.isOnDeviceRecognitionAvailable(getContext());

        JSObject ret = new JSObject();
        ret.put("available", onDeviceAvailable && apiSupportsAudioSource);
        ret.put("onDeviceSupported", onDeviceAvailable);
        ret.put("audioFileInputSupported", apiSupportsAudioSource);
        ret.put("engine", "android-ondevice-speech");
        ret.put("locale", locale);
        call.resolve(ret);
    }

    @PluginMethod
    public void transcribe(PluginCall call) {
        String locale = call.getString("locale", "tr-TR");
        String audioBase64 = call.getString("audioBase64");
        if (audioBase64 == null || audioBase64.isEmpty()) {
            call.reject("STT_FAILED: Ses verisi boş.", "STT_FAILED");
            return;
        }

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
            || !SpeechRecognizer.isOnDeviceRecognitionAvailable(getContext())) {
            call.reject(
                "STT_UNAVAILABLE: Bu Android cihazda çevrimdışı Türkçe dosya konuşma tanıma desteklenmiyor.",
                "STT_UNAVAILABLE"
            );
            return;
        }

        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED) {
            call.reject("PERMISSION_DENIED: Mikrofon izni verilmedi.", "PERMISSION_DENIED");
            return;
        }

        byte[] audioBytes;
        try {
            audioBytes = Base64.decode(audioBase64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("STT_FAILED: Geçersiz ses verisi.", "STT_FAILED", e);
            return;
        }

        new Handler(Looper.getMainLooper()).post(() -> {
            SpeechRecognizer recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(getContext());
            AtomicBoolean settled = new AtomicBoolean(false);
            ParcelFileDescriptor readFd = null;
            ParcelFileDescriptor writeFd = null;

            try {
                ParcelFileDescriptor[] pipe = ParcelFileDescriptor.createPipe();
                readFd = pipe[0];
                writeFd = pipe[1];
            } catch (Exception e) {
                recognizer.destroy();
                call.reject("STT_FAILED: Ses akışı açılamadı.", "STT_FAILED", e);
                return;
            }

            final ParcelFileDescriptor finalReadFd = readFd;
            final ParcelFileDescriptor finalWriteFd = writeFd;

            recognizer.setRecognitionListener(new RecognitionListener() {
                @Override public void onReadyForSpeech(Bundle params) {}
                @Override public void onBeginningOfSpeech() {}
                @Override public void onRmsChanged(float rmsdB) {}
                @Override public void onBufferReceived(byte[] buffer) {}
                @Override public void onEndOfSpeech() {}
                @Override public void onPartialResults(Bundle partialResults) {}
                @Override public void onEvent(int eventType, Bundle params) {}

                @Override
                public void onError(int error) {
                    if (!settled.compareAndSet(false, true)) return;
                    cleanup(recognizer, finalReadFd, finalWriteFd);
                    call.reject("STT_FAILED: Çevrimdışı konuşma tanıma hatası (" + error + ").", "STT_FAILED");
                }

                @Override
                public void onResults(Bundle results) {
                    if (!settled.compareAndSet(false, true)) return;
                    cleanup(recognizer, finalReadFd, finalWriteFd);
                    ArrayList<String> matches = results.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
                    String text = (matches != null && !matches.isEmpty()) ? matches.get(0) : "";
                    JSObject ret = new JSObject();
                    ret.put("text", text);
                    ret.put("engine", "android-ondevice-speech");
                    ret.put("locale", locale);
                    call.resolve(ret);
                }
            });

            Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
            intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, locale);
            intent.putExtra(RecognizerIntent.EXTRA_ONLY_RETURN_LANGUAGE_PREFERENCE, locale);
            intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true);
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, finalReadFd);
            recognizer.startListening(intent);

            new Thread(() -> {
                try (OutputStream out = new ParcelFileDescriptor.AutoCloseOutputStream(finalWriteFd)) {
                    out.write(audioBytes);
                    out.flush();
                } catch (Exception ignored) {
                }
            }).start();
        });
    }

    private void cleanup(SpeechRecognizer recognizer, ParcelFileDescriptor r, ParcelFileDescriptor w) {
        try { recognizer.destroy(); } catch (Exception ignored) {}
        try { if (r != null) r.close(); } catch (Exception ignored) {}
        try { if (w != null) w.close(); } catch (Exception ignored) {}
    }
}
