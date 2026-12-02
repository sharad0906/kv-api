-- Remember that the payer opted into UPI AutoPay when the order was created, so capture can create the mandate (US-PAY-02).
ALTER TABLE payments ADD COLUMN autopay_requested boolean NOT NULL DEFAULT false;
