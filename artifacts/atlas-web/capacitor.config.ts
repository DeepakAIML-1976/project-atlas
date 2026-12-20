/**
 * Capacitor Mobile App Provision Config (Android & iOS)
 *
 * When ready to build native Android APK / iOS IPA from this exact web codebase:
 *   1. pnpm --filter @workspace/atlas-web run build
 *   2. npx @capacitor/cli add android   (and/or: npx @capacitor/cli add ios)
 *   3. npx @capacitor/cli sync
 *   4. npx @capacitor/cli open android  (or ios)
 *
 * All API requests automatically resolve against VITE_API_BASE_URL (or your company Web server URL),
 * auth tokens persist across mobile app suspends, and multi-device sessions stay signed in concurrently.
 */
const config = {
  appId: 'com.projectatlas.digitaltwin',
  appName: 'Project Atlas',
  webDir: 'dist/public',
  bundledWebRuntime: false,
  server: {
    androidScheme: 'https',
    iosScheme: 'https',
    allowNavigation: [
      'digital-twin-suite.onrender.com',
      'login.microsoftonline.com',
      '*.kentplc.com',
    ],
  },
  plugins: {
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert'],
    },
    Keyboard: {
      resize: 'body',
      resizeOnFullScreen: true,
    },
  },
};

export default config;
