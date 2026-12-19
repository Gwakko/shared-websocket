import { ref, onUnmounted, watch, nextTick, type Ref } from 'vue';
import { useSharedWebSocket } from './plugin';

/**
 * Two-way state sync across browser tabs.
 * - Without callback: reactive ref synced across tabs.
 * - With callback: called when any tab updates this key — side effects.
 *
 * @example
 * // Reactive two-way sync
 * const cart = useSocketSync<Cart>('cart', { items: [] });
 * cart.value = { items: [1, 2, 3] }; // syncs to all tabs
 *
 * @example
 * // With side effect callback
 * const cart = useSocketSync<Cart>('cart', { items: [] }, (cart) => {
 *   document.title = `Cart (${cart.items.length})`;
 *   analytics.track('cart_updated');
 * });
 */
export function useSocketSync<T>(key: string, initialValue: T, callback?: (value: T) => void): Ref<T> {
  const socket = useSharedWebSocket();
  const value = ref<T>(socket.getSync<T>(key) ?? initialValue) as Ref<T>;

  // A remote removal (unsync) resets the ref; that reset must not be synced back
  // or it would resurrect the key in every tab.
  let applyingRemoval = false;
  const unsub = socket.onSync<T | undefined>(key, (v) => {
    if (v === undefined) {
      applyingRemoval = true;
      value.value = initialValue;
      void nextTick(() => {
        applyingRemoval = false;
      });
      callback?.(initialValue);
      return;
    }
    value.value = v;
    callback?.(v);
  });

  watch(
    value,
    (newVal) => {
      if (applyingRemoval) return;
      socket.sync(key, newVal);
    },
    { deep: true },
  );

  onUnmounted(unsub);
  return value;
}
