import { z } from 'zod';
import { commonEnvelope } from './common.js';

export const receiptLineItem = z.object({
  description: z.string(),
  quantity: z.number(),
  unitPrice: z.number(),
  total: z.number(),
});

export const receiptFields = z.object({
  envelope: commonEnvelope,
  merchant: z.string(),
  receiptNumber: z.string().nullable(),
  purchaseDate: z.string(),
  paymentMethod: z.string(),
  currency: z.string().length(3),
  subtotal: z.number(),
  tax: z.number(),
  total: z.number(),
  lineItems: z.array(receiptLineItem),
});

export type ReceiptFields = z.infer<typeof receiptFields>;
export type ReceiptLineItem = z.infer<typeof receiptLineItem>;
