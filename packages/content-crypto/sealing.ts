// Which fields of which records and Trail events are sealed, and the read/write steps the store applies to them.
export {
  conversationOf,
  isSealableEvent,
  legacyCandidates,
  needsSealing,
  openEventData,
  openRecord,
  sealEventData,
  sealRecord,
  sealedConversations,
  sealedInEvents,
  withoutForgedSeals,
} from './lib/seal.ts';
