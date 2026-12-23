package com.gunluk.mobile;

import android.os.Build;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(OnDeviceSttPlugin.class);
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        // Günlük içeriği "son uygulamalar" önizlemesinde görünmesin
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            setRecentsScreenshotEnabled(false);
        }
    }
}
