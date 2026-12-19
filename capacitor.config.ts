import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.gunluk.mobile',
  appName: 'Günlük',
  webDir: 'dist',
  ios: {
    contentInset: 'never',
  },
};

export default config;
