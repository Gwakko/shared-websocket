import { useEffect, useState, useEffectEvent } from 'react';
import { useSharedWebSocket } from './context';

/**
 * Two-way state sync across browser tabs.
 * - Without callback: returns [value, setter] (like useState but synced).
 * - With callback: calls your handler when any tab updates this key.
 *
 * While the socket is null the setter updates local state only; it broadcasts
 * once the socket is ready.
 *
 * The third tuple element removes the key in every tab (`ws.unsync`); the hook
 * then falls back to `initialValue` everywhere.
 *
 * @example
 * const [cart, setCart, clearCart] = useSocketSync<Cart>('cart', { items: [] });
 */
export function useSocketSync<T>(
  key: string,
  initialValue: T,
  callback?: (value: T) => void,
): [T, (value: T) => void, () => void] {
  const socket = useSharedWebSocket();
  const [value, setValue] = useState<T>(() => socket?.getSync<T>(key) ?? initialValue);

  const onSync = useEffectEvent((synced: T | undefined) => {
    // `undefined` means the key was removed with unsync(): fall back to the initial value.
    const next = synced === undefined ? initialValue : synced;
    setValue(next);
    callback?.(next);
  });

  useEffect(() => {
    if (!socket) return;
    // The socket can appear after the first render and a restored (syncPersist)
    // value never fires an event, so read the current value once.
    const current = socket.getSync<T>(key);
    if (current !== undefined) setValue(current);
    return socket.onSync<T | undefined>(key, onSync);
  }, [socket, key]);

  const setAndSync = useEffectEvent((newValue: T) => {
    setValue(newValue);
    socket?.sync(key, newValue);
  });

  const clear = useEffectEvent(() => {
    setValue(initialValue);
    socket?.unsync(key);
  });

  return [value, setAndSync, clear];
}
