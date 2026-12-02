import { z } from 'zod'

export const meterSchema = z.object({
  meterKey: z.string().min(1).describe('Unique meter key, e.g. "5h", "7d", "balance:USD"'),
  product: z.string().optional().describe('Product identifier'),
  label: z.string().min(1).describe('Meter name displayed on the card'),
  kind: z.enum(['percent', 'count', 'balance']).describe('Type of quota'),
  window: z.enum(['5h', 'day', 'week', 'month', 'rolling']).optional(),
  modelGroup: z.string().optional(),
  remaining: z.number().finite().describe('Remaining amount or percentage (0–100)'),
  total: z.number().finite().optional(),
  unit: z.string().optional().describe('Unit such as "%", "USD", or "CNY"'),
  resetsAt: z.number().finite().optional().describe('Reset time in epoch milliseconds'),
})
