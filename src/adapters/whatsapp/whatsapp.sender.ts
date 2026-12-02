export const WHATSAPP_SENDER = Symbol('WhatsAppSender');
export interface WhatsAppMessage { phoneE164: string; templateName: string; text: string }
/** WhatsApp Business adapter; only used for users who opted in. */
export interface WhatsAppSender { send(msg: WhatsAppMessage): Promise<void> }
