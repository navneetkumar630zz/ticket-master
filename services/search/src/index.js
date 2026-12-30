import { Client } from '@opensearch-project/opensearch';
import { z } from 'zod';
import { HttpError, env, logger, parse, startService } from '@tm/shared';
import { EVENTS_INDEX } from '@tm/shared/search';

const CDN_TTL_SECONDS = 10;
const opensearch = new Client({ node: env('OPENSEARCH_URL'), requestTimeout: 3000, maxRetries: 2 });

const searchQuery = z.object({
  term: z.string().trim().min(1).max(100),
  location: z.string().trim().min(1).max(100).optional(),
  type: z.enum(['concert', 'sports', 'theater', 'other']).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  page: z.coerce.number().int().min(1).max(50).default(1),
});

startService({
  name: 'search-service',
  onShutdown: () => opensearch.close(),
  routes(app) {
    app.get('/event/search', async (req, res) => {
      const { term, location, type, limit, page } = parse(searchQuery, req.query);
      const filter = [{ range: { startsAt: { gt: 'now' } } }];
      if (location) filter.push({ term: { city: location } });
      if (type) filter.push({ term: { type } });

      const { body } = await opensearch.search({
        index: EVENTS_INDEX,
        body: {
          from: (page - 1) * limit,
          size: limit,
          track_total_hits: false,
          _source: { excludes: ['description', 'indexedAt'] },
          query: {
            bool: {
              filter,
              // Every word has to match somewhere, allowing for typos...
              must: { match: { searchText: { query: term, operator: 'and', fuzziness: 'AUTO', prefix_length: 1 } } },
              // ...and matches in the name or performer rank first.
              should: { multi_match: { query: term, fields: ['name^3', 'performerName^2', 'venueName'] } },
            },
          },
          sort: ['_score', { startsAt: 'asc' }],
        },
      }).catch((err) => {
        logger.error({ err: err.message }, 'search failed');
        throw new HttpError(503, 'UNAVAILABLE', 'Search is briefly unavailable, please try again');
      });
      res.set('Cache-Control', `public, max-age=0, s-maxage=${CDN_TTL_SECONDS}`);
      res.json(body.hits.hits.map((hit) => ({ id: hit._id, ...hit._source })));
    });
  },
});
