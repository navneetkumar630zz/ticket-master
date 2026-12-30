// Imported as '@tm/shared/search': only the search service and the indexer need it.
// Change the version when the mapping changes: the indexer then builds the new index from scratch.
export const EVENTS_INDEX = 'events-v2';

const text = { type: 'text' };
// Everything searchable in one field, so "coldplay concert mumbai" can match across fields.
const copy_to = 'searchText';
export const eventsIndexBody = {
  settings: { number_of_shards: 1, auto_expand_replicas: '0-2' },
  mappings: {
    dynamic: 'strict',
    properties: {
      searchText: text,
      name: { ...text, copy_to },
      description: { ...text, copy_to },
      performerName: { ...text, copy_to },
      venueName: { ...text, copy_to },
      city: { type: 'keyword', normalizer: 'lowercase', copy_to },
      type: { type: 'keyword' },
      startsAt: { type: 'date' },
      bannerImage: { type: 'keyword', index: false },
      venueId: { type: 'keyword', index: false },
      performerId: { type: 'keyword', index: false },
      indexedAt: { type: 'date' },
    },
  },
};
