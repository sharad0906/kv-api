import { Injectable } from '@nestjs/common';
import { PushMessage, PushSender } from './push/push.sender';
import { SmsMessage, SmsSender } from './sms/sms.sender';
import { WhatsAppMessage, WhatsAppSender } from './whatsapp/whatsapp.sender';

const keep = <T>(arr: T[], item: T) => { arr.push(item); if (arr.length > 200) arr.shift(); };

/** Deterministic mocks: nothing leaves the process; the outbox lets tests and devs see what would have been sent. */
@Injectable()
export class MockPushSender implements PushSender {
  readonly outbox: { tokens: string[]; msg: PushMessage }[] = [];
  async send(tokens: string[], msg: PushMessage) { keep(this.outbox, { tokens, msg }); }
}
@Injectable()
export class MockSmsSender implements SmsSender {
  readonly outbox: SmsMessage[] = [];
  async send(msg: SmsMessage) { keep(this.outbox, msg); }
}
@Injectable()
export class MockWhatsAppSender implements WhatsAppSender {
  readonly outbox: WhatsAppMessage[] = [];
  async send(msg: WhatsAppMessage) { keep(this.outbox, msg); }
}
