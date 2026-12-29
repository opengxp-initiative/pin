import type { Policy } from '@pin/core';

/** The server keeps one policy; a page changes its own fields and sends the rest back as loaded. */
export const mergePolicy = (latest: Policy, own: Partial<Policy>): Policy => ({ ...latest, ...own });

export const toggled = (list: string[], value: string) =>
  list.includes(value) ? list.filter(item => item !== value) : [...list, value];
