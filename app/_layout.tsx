import 'react-native-gesture-handler';
import React, { useEffect } from 'react';
import { View } from 'react-native';
import { Stack, usePathname } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';
import { statusBarVeil } from '@/lib/statusBarVeil';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import * as SplashScreen from 'expo-splash-screen';
import { useFonts } from 'expo-font';
import { DataProvider } from '@/state/DataContext';
import { AppDialogHost } from '@/lib/dialog';
import { applyGlobalFont } from '@/theme/globalFont';
import { tokens } from '@/theme';

SplashScreen.preventAutoHideAsync();
applyGlobalFont();

/**
 * Маска над контентом под системной строкой статусов.
 * Контент при скролле уходит ПОД статус-бар, маска закрывает его прежде, чем он
 * встретится с системными иконками — иконки остаются читаемыми, кашу не видно.
 * Цвет = верхний стоп фонового градиента (#F2F4F9).
 */
const SHEET_ROUTES = ['/currency-picker', '/option-picker', '/action-sheet', '/tax-breakdown', '/payout', '/bank-timing-detail', '/date-picker', '/goal-icon-picker', '/settings/manual-rates', '/settings/free-capital-entry', '/catalog/instrument-detail', '/asset/balance-adjust', '/asset/rate-adjust'];

function StatusBarMask() {
  const insets = useSafeAreaInsets();
  const pathname = usePathname();
  // Непрозрачность живая: экран может опустить маску, когда под строкой у него
  // своя картинка (главная в непрокрученном состоянии). См. statusBarVeil.
  const style = useAnimatedStyle(() => ({ opacity: statusBarVeil.value }));
  // Пока открыт нативный шит — не рисуем маску поверх статус-бара, иначе она
  // перекрывает системное затемнение фона под шитом (строка остаётся «светлой»).
  if (SHEET_ROUTES.includes(pathname)) return null;
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        {
          position: 'absolute',
          top: 0, left: 0, right: 0,
          height: insets.top,
          backgroundColor: tokens.backgroundGradient.colors[0],
        },
        style,
      ]}
    />
  );
}

export default function RootLayout() {
  const [fontsLoaded] = useFonts({
    Onest_400Regular: require('../assets/fonts/Onest-Regular.ttf'),
    Onest_500Medium: require('../assets/fonts/Onest-Medium.ttf'),
    Onest_600SemiBold: require('../assets/fonts/Onest-SemiBold.ttf'),
    Onest_700Bold: require('../assets/fonts/Onest-Bold.ttf'),
    Onest_800ExtraBold: require('../assets/fonts/Onest-ExtraBold.ttf'),
  });

  useEffect(() => {
    if (fontsLoaded) SplashScreen.hideAsync();
  }, [fontsLoaded]);

  if (!fontsLoaded) return null;

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <DataProvider>
          <StatusBar style="dark" />
          <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: 'transparent' } }}>
            <Stack.Screen name="(tabs)" />
            <Stack.Screen name="asset/[id]" options={{ presentation: 'card' }} />
            {/* Нативный шит: затемнение от ОС просто проявляется (не едет со шитом),
                animation:"none" убирает лишний stack-fade поверх нативного слайда. */}
            <Stack.Screen
              name="currency-picker"
              options={{
                presentation: 'formSheet',
                sheetAllowedDetents: 'fitToContents',
                sheetCornerRadius: 24,
                sheetGrabberVisible: false,
                gestureEnabled: true,
                animation: 'none',
              }}
            />
            <Stack.Screen
              name="action-sheet"
              options={{
                presentation: 'formSheet',
                sheetAllowedDetents: 'fitToContents',
                sheetCornerRadius: 24,
                sheetGrabberVisible: false,
                gestureEnabled: true,
                animation: 'none',
              }}
            />
            <Stack.Screen
              name="payout"
              options={{
                presentation: 'formSheet',
                sheetAllowedDetents: 'fitToContents',
                sheetCornerRadius: 24,
                sheetGrabberVisible: false,
                gestureEnabled: true,
                animation: 'none',
              }}
            />
            <Stack.Screen
              name="bank-timing-detail"
              options={{
                presentation: 'formSheet',
                sheetAllowedDetents: 'fitToContents',
                sheetCornerRadius: 24,
                sheetGrabberVisible: false,
                gestureEnabled: true,
                animation: 'none',
              }}
            />
            <Stack.Screen
              name="tax-breakdown"
              options={{
                presentation: 'formSheet',
                // С 2027 года внутри список банков — может быть выше экрана.
                sheetAllowedDetents: [0.92],
                sheetCornerRadius: 24,
                sheetGrabberVisible: false,
                gestureEnabled: true,
                animation: 'none',
              }}
            />
            <Stack.Screen
              name="option-picker"
              options={{
                presentation: 'formSheet',
                sheetAllowedDetents: 'fitToContents',
                sheetCornerRadius: 24,
                sheetGrabberVisible: false,
                gestureEnabled: true,
                animation: 'none',
              }}
            />
            <Stack.Screen
              name="goal-icon-picker"
              options={{
                presentation: 'formSheet',
                sheetAllowedDetents: 'fitToContents',
                sheetCornerRadius: 24,
                sheetGrabberVisible: false,
                gestureEnabled: true,
                animation: 'none',
              }}
            />
            <Stack.Screen
              name="settings/manual-rates"
              options={{
                presentation: 'formSheet',
                sheetAllowedDetents: 'fitToContents',
                sheetCornerRadius: 24,
                sheetGrabberVisible: false,
                gestureEnabled: true,
                animation: 'none',
              }}
            />
            <Stack.Screen
              name="settings/free-capital-entry"
              options={{
                presentation: 'formSheet',
                sheetAllowedDetents: 'fitToContents',
                sheetCornerRadius: 24,
                sheetGrabberVisible: false,
                gestureEnabled: true,
                animation: 'none',
              }}
            />
            <Stack.Screen
              name="catalog/instrument-detail"
              options={{
                presentation: 'formSheet',
                sheetAllowedDetents: 'fitToContents',
                sheetCornerRadius: 24,
                sheetGrabberVisible: false,
                gestureEnabled: true,
                animation: 'none',
              }}
            />
            <Stack.Screen
              name="asset/balance-adjust"
              options={{
                presentation: 'formSheet',
                // Не fitToContents: форма растёт вместе с историей операций и легко
                // становится выше экрана — нужен гарантированный скролл, а не подгонка.
                sheetAllowedDetents: [0.92],
                sheetCornerRadius: 24,
                sheetGrabberVisible: false,
                gestureEnabled: true,
                animation: 'none',
              }}
            />
            <Stack.Screen
              name="asset/rate-adjust"
              options={{
                presentation: 'formSheet',
                sheetAllowedDetents: [0.92],
                sheetCornerRadius: 24,
                sheetGrabberVisible: false,
                gestureEnabled: true,
                animation: 'none',
              }}
            />
            {/* Не нативный formSheet: экран сам рисует Modal+Animated шит (высота
                грид-сетки прыгает 5↔6 недель — нативный формшит на Android дёргал
                высоту при этом, здесь обычный layout RN, без скачков). */}
            <Stack.Screen
              name="date-picker"
              options={{
                presentation: 'transparentModal',
                animation: 'none',
              }}
            />
          </Stack>
          <StatusBarMask />
          <AppDialogHost />
        </DataProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
