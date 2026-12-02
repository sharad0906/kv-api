export const PUSH_SENDER = Symbol('PushSender');
export interface PushMessage { title: string; body: string; deepLink?: string }
/** FCM adapter. Tokens come from `devices`; never log tokens or message bodies. */
export interface PushSender { send(tokens: string[], msg: PushMessage): Promise<void> }
