import { z } from 'zod';
import { defineRecord, iso, name, record, strings } from './spec.ts';

const duty = z.enum(['privacy', 'legal', 'qa']);
const area = z.enum(['people', 'security', 'models', 'budgets', 'quality', 'integrations']);

export const groupRecords = [
  defineRecord({
    kind: 'group',
    purpose:
      'A set of people in one workspace whose members gain the duty roles and administration areas it grants, ' +
      'and whose optional policy rules narrow the models, tools and presets its members may use. ' +
      'Made in Pin (manual) or provisioned by SCIM (members and name then come from the identity provider). ' +
      'Deleting one keeps the record with no members and no grants.',
    schema: record({
      name,
      source: z.enum(['scim', 'manual']),
      externalId: z.string().nullable().optional(),
      members: strings,
      grants: z.looseObject({ roles: z.array(duty).optional(), adminAreas: z.array(area).optional() }),
      // Policy rules for members; they only narrow the workspace policy (apps/server/src/group-policy.ts).
      policy: z
        .looseObject({
          models: strings.optional(),
          tools: strings.optional(),
          presets: strings.optional(),
          localOnly: z.boolean().optional(),
        })
        .optional(),
      createdAt: iso,
      createdBy: z.string(),
      updatedAt: iso.optional(),
      scimClient: z.string().optional(),
      deletedAt: iso.optional(),
      deletedBy: z.string().optional(),
    }),
    owner: 'people administrators (duties) and full administrators (areas); SCIM for provisioned members',
    retention: 'operational',
    personalData: 'pseudonymous',
  }),
];
