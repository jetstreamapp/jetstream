import { z } from 'zod';
import { SalesforceIdSchema } from './api-shared.types';

export const CreateJobRequestSchema = z
  .object({
    type: z.enum(['INSERT', 'UPDATE', 'UPSERT', 'DELETE', 'HARD_DELETE', 'QUERY', 'QUERY_ALL']),
    sObject: z.string(),
    serialMode: z.boolean().nullish(),
    externalId: z.string().nullish(),
    assignmentRuleId: SalesforceIdSchema.nullish(),
    hasZipAttachment: z.boolean().nullish(),
  })
  .refine((data) => (data.type === 'UPSERT' ? !!data.externalId : true), 'ExternalId is required for Upsert');
export type CreateJobRequest = z.infer<typeof CreateJobRequestSchema>;

export const CreateQueryJobRequestSchema = z.object({
  query: z.string(),
  queryAll: z.boolean().nullish(),
});
export type CreateQueryJobRequest = z.infer<typeof CreateQueryJobRequestSchema>;
