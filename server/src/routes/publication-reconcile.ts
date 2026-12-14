import { z } from 'zod'

/** Optional record ids let a single retry piggyback on the batch endpoint. */
export const reconcileSchema = z.object({
  ids: z.array(z.uuid()).max(50).optional(),
}).strict()
