// Core
export { SharedWebSocket } from './SharedWebSocket';
export { withSocket } from './withSocket';

// Tab Sync (standalone — no WebSocket needed)
export { TabSync } from './TabSync';

// Internal components (for advanced usage)
export { MessageBus } from './MessageBus';
export { TabCoordinator } from './TabCoordinator';
export { SharedSocket } from './SharedSocket';
export { WorkerSocket } from './WorkerSocket';
export { SubscriptionManager } from './SubscriptionManager';

// Types
export type { PushConfig } from './PushManager';
export type { WithSocketCallback, WithSocketOptions, SocketScope } from './withSocket';
export type {
  SharedWebSocketOptions,
  SocketState,
  TabRole,
  Unsubscribe,
  EventHandler,
  Channel,
  EventProtocol,
  BusMessage,
  SocketLifecycleHandlers,
  EventMap,
  RequestMap,
  RequestOptions,
  SendLimits,
  LooseFor,
  PatternHandler,
  WhenConnectedOptions,
  OnOptions,
  WaitForOptions,
  ResumeOptions,
  SyncPersistOptions,
  SocketStats,
  Logger,
  Middleware,
  PushNotificationOptions,
  Codec,
  FrameKind,
  FramePayload,
  ChannelAckResult,
  StreamOptions,
} from './types';
export { SendLimitError } from './utils/sendLimits';
