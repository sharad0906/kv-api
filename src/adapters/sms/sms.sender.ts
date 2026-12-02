export const SMS_SENDER = Symbol('SmsSender');
export interface SmsMessage { phoneE164: string; templateId: string; text: string }
/** Transactional SMS. India requires a DLT-registered template id per message type. */
export interface SmsSender { send(msg: SmsMessage): Promise<void> }
