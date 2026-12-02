/*
 * Copyright 2026 The Backstage Authors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { mockServices } from '@backstage/backend-test-utils';
import { ConfigReader } from '@backstage/config';
import {
  NotImplementedError,
  ServiceUnavailableError,
} from '@backstage/errors';
import { normalizeEntityRef, SpannerGraphService } from './SpannerGraphService';

describe('SpannerGraphService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('executes a parameterized ISO GQL MATCH ACYCLIC query and deduplicates nodes and edges', async () => {
    const run = jest.fn().mockResolvedValue([
      [
        {
          toJSON: () => ({
            path: [
              {
                kind: 'node',
                properties: {
                  entity_ref: 'component:default/checkout-service',
                  kind: 'component',
                  namespace: 'default',
                  name: 'checkout-service',
                  title: 'Checkout Service',
                  lifecycle: 'production',
                },
              },
              {
                kind: 'edge',
                properties: {
                  source_entity_ref: 'component:default/checkout-service',
                  target_entity_ref: 'resource:default/orders-spanner-db',
                  relation_type: 'dependsOn',
                },
              },
              {
                kind: 'node',
                properties: {
                  entity_ref: 'resource:default/orders-spanner-db',
                  kind: 'resource',
                  namespace: 'default',
                  name: 'orders-spanner-db',
                  title: 'Orders DB',
                  lifecycle: 'production',
                },
              },
            ],
          }),
        },
        {
          toJSON: () => ({
            path: [
              {
                kind: 'node',
                properties: {
                  entity_ref: 'component:default/checkout-service',
                  kind: 'component',
                  namespace: 'default',
                  name: 'checkout-service',
                },
              },
              {
                kind: 'edge',
                properties: {
                  source_entity_ref: 'component:default/checkout-service',
                  target_entity_ref: 'resource:default/orders-spanner-db',
                  relation_type: 'dependsOn',
                },
              },
              {
                kind: 'edge',
                properties: {
                  source_entity_ref: 'component:default/checkout-service',
                  target_entity_ref: 'resource:default/missing-node',
                  relation_type: 'dependsOn',
                },
              },
            ],
          }),
        },
      ],
    ]);

    const service = new SpannerGraphService(
      {
        instanceId: 'backstage-graph',
        databaseId: 'backstage-catalog',
      },
      mockServices.logger.mock(),
      { run },
    );

    const subgraph = await service.getSubgraph({
      root: 'Component:Default/checkout-service',
      maxDepth: 2,
      direction: 'outgoing',
      relationTypes: ['dependsOn'],
      entityKinds: ['Resource', 'Component'],
    });

    expect(subgraph.rootEntityRef).toBe('component:default/checkout-service');
    expect(subgraph.depth).toBe(2);
    expect(subgraph.nodes).toHaveLength(2);
    expect(subgraph.edges).toEqual([
      {
        from: 'component:default/checkout-service',
        to: 'resource:default/orders-spanner-db',
        type: 'dependsOn',
        label: 'dependsOn',
      },
    ]);
    expect(run).toHaveBeenCalledWith({
      sql: expect.stringContaining(
        '(-[e:Relation WHERE e.relation_type IN UNNEST(@relationTypes)]->){1,2}',
      ),
      params: {
        rootRef: 'component:default/checkout-service',
        maxPaths: 500,
        relationTypes: ['dependsOn'],
        entityKinds: ['resource', 'component'],
      },
    });
  });

  it('falls back to looking up the isolated root node in entities when the GQL path query returns zero rows', async () => {
    const run = jest
      .fn()
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([
        [
          {
            toJSON: () => ({
              entity_ref: 'component:default/audit-archiver-isolated',
              kind: 'component',
              namespace: 'default',
              name: 'audit-archiver-isolated',
              title: 'Isolated Compliance Audit Archiver',
              lifecycle: 'experimental',
              owner_ref: 'group:default/data-platform',
            }),
          },
        ],
      ]);

    const service = new SpannerGraphService(
      {
        instanceId: 'backstage-graph',
        databaseId: 'backstage-catalog',
        maxDepth: 3,
      },
      mockServices.logger.mock(),
      { run },
    );

    const subgraph = await service.getSubgraph({
      root: 'Component:Default/audit-archiver-isolated',
      maxDepth: 9,
      direction: 'incoming',
    });

    expect(subgraph.depth).toBe(3);
    expect(subgraph.edges).toEqual([]);
    expect(subgraph.nodes).toEqual([
      {
        id: 'component:default/audit-archiver-isolated',
        kind: 'component',
        namespace: 'default',
        name: 'audit-archiver-isolated',
        title: 'Isolated Compliance Audit Archiver',
        description: undefined,
        lifecycle: 'experimental',
        ownerRef: 'group:default/data-platform',
        systemRef: undefined,
      },
    ]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0].sql).toContain('FROM entities');
  });

  it('proxies natural language queries to aiServiceUrl and validates config', async () => {
    const config = new ConfigReader({
      spannerGraph: {
        projectId: 'demo-gcp',
        instanceId: 'demo-instance',
        databaseId: 'demo-db',
        graphName: 'BackstageCatalogGraph',
        maxDepth: 4,
        aiServiceUrl: 'http://localhost:8085/',
      },
    });

    const service = SpannerGraphService.fromConfig(
      config,
      mockServices.logger.mock(),
      { run: jest.fn() },
    );

    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        answer: 'Orders Spanner DB has 3 upstream dependents.',
        executedGql: 'GRAPH BackstageCatalogGraph MATCH ...',
        matchedNodes: [
          {
            id: 'resource:default/orders-spanner-db',
            kind: 'resource',
            namespace: 'default',
            name: 'orders-spanner-db',
          },
        ],
      }),
    } as Response);

    const result = await service.executeNaturalQuery(
      'What depends on orders-spanner-db?',
    );

    expect(fetchSpy).toHaveBeenCalledWith(
      'http://localhost:8085/v1/graph/natural-query',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(result.answer).toBe('Orders Spanner DB has 3 upstream dependents.');
    expect(result.matchedNodes).toHaveLength(1);
    expect(normalizeEntityRef('Resource:Default/orders-spanner-db')).toBe(
      'resource:default/orders-spanner-db',
    );
  });

  it('translates natural language queries into parameterized MATCH p = ACYCLIC GQL using an OpenAI-compatible LLM provider', async () => {
    const run = jest
      .fn()
      .mockResolvedValueOnce([
        [
          {
            toJSON: () => ({
              entity_ref: 'resource:default/orders-spanner-db',
            }),
          },
        ],
      ])
      .mockResolvedValueOnce([
        [
          {
            toJSON: () => ({
              path: [
                {
                  kind: 'node',
                  properties: {
                    entity_ref: 'resource:default/orders-spanner-db',
                    kind: 'resource',
                    namespace: 'default',
                    name: 'orders-spanner-db',
                  },
                },
                {
                  kind: 'edge',
                  properties: {
                    source_entity_ref: 'component:default/checkout-service',
                    target_entity_ref: 'resource:default/orders-spanner-db',
                    relation_type: 'dependsOn',
                  },
                },
                {
                  kind: 'node',
                  properties: {
                    entity_ref: 'component:default/checkout-service',
                    kind: 'component',
                    namespace: 'default',
                    name: 'checkout-service',
                    lifecycle: 'production',
                  },
                },
              ],
            }),
          },
        ],
      ]);

    const config = new ConfigReader({
      spannerGraph: {
        instanceId: 'demo-instance',
        databaseId: 'demo-db',
        llm: {
          provider: 'litellm',
          baseUrl: 'http://localhost:4000/v1',
          model: 'gemini-3-flash-preview',
        },
      },
    });

    const service = SpannerGraphService.fromConfig(
      config,
      mockServices.logger.mock(),
      { run },
    );

    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                rootEntityRef: 'orders-spanner-db',
                direction: 'incoming',
                maxDepth: 2,
                relationTypes: ['dependsOn'],
                entityKinds: ['component'],
                lifecycle: 'production',
              }),
            },
          },
        ],
      }),
    } as Response);

    const result = await service.executeNaturalQuery(
      'Which production services depend on orders-spanner-db?',
    );

    expect(result.executedGql).toContain('MATCH p = ACYCLIC');
    expect(result.matchedNodes).toEqual([
      expect.objectContaining({
        id: 'component:default/checkout-service',
        lifecycle: 'production',
      }),
    ]);
    expect(result.answer).toContain('component:default/checkout-service');
  });

  it('throws ServiceUnavailableError when LLM JSON violates NaturalGraphQueryIntentSchema or upstream fetch fails', async () => {
    const config = new ConfigReader({
      spannerGraph: {
        instanceId: 'demo-instance',
        databaseId: 'demo-db',
        llm: {
          provider: 'litellm',
          baseUrl: 'http://localhost:4000/v1',
          model: 'gpt-4o-mini',
        },
      },
    });
    const service = SpannerGraphService.fromConfig(
      config,
      mockServices.logger.mock(),
      { run: jest.fn() },
    );

    jest.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                rootEntityRef: 'orders-spanner-db',
                direction: 'incoming',
                relationTypes: ['notARealRelation'],
              }),
            },
          },
        ],
      }),
    } as Response);

    await expect(
      service.executeNaturalQuery('What depends on orders-spanner-db?'),
    ).rejects.toThrow(ServiceUnavailableError);

    jest
      .spyOn(global, 'fetch')
      .mockRejectedValueOnce(new TypeError('fetch failed: ECONNREFUSED'));

    await expect(
      service.executeNaturalQuery('What depends on orders-spanner-db?'),
    ).rejects.toThrow(ServiceUnavailableError);
  });

  it('requires an explicit spannerGraph.llm.model for openai and litellm providers and trims API key env vars', async () => {
    const missingModelService = SpannerGraphService.fromConfig(
      new ConfigReader({
        spannerGraph: {
          instanceId: 'demo-instance',
          databaseId: 'demo-db',
          llm: {
            provider: 'openai',
            baseUrl: 'https://api.openai.com/v1',
          },
        },
      }),
      mockServices.logger.mock(),
      { run: jest.fn() },
    );

    await expect(
      missingModelService.executeNaturalQuery(
        'What depends on orders-spanner-db?',
      ),
    ).rejects.toThrow(NotImplementedError);

    const originalOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = '  sk-trimmed-key  ';
    try {
      const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  rootEntityRef: 'resource:default/orders-spanner-db',
                  direction: 'incoming',
                  maxDepth: 2,
                }),
              },
            },
          ],
        }),
      } as Response);

      const validService = SpannerGraphService.fromConfig(
        new ConfigReader({
          spannerGraph: {
            instanceId: 'demo-instance',
            databaseId: 'demo-db',
            llm: {
              provider: 'openai',
              baseUrl: 'https://api.openai.com/v1',
              model: 'gpt-4o-mini',
            },
          },
        }),
        mockServices.logger.mock(),
        { run: jest.fn().mockResolvedValue([[]]) },
      );

      await validService.executeNaturalQuery(
        'What depends on orders-spanner-db?',
      );
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://api.openai.com/v1/chat/completions',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer sk-trimmed-key',
          }),
        }),
      );
    } finally {
      if (originalOpenAiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = originalOpenAiKey;
      }
    }
  });

  it('builds matchedNodes strictly from target_ref while keeping intermediate path nodes in subgraph.nodes', async () => {
    const run = jest.fn().mockResolvedValueOnce([
      [
        {
          toJSON: () => ({
            target_ref: 'component:default/web-storefront',
            path: [
              {
                kind: 'node',
                properties: {
                  entity_ref: 'resource:default/orders-spanner-db',
                  kind: 'resource',
                  namespace: 'default',
                  name: 'orders-spanner-db',
                },
              },
              {
                kind: 'edge',
                properties: {
                  source_entity_ref: 'component:default/checkout-service',
                  target_entity_ref: 'resource:default/orders-spanner-db',
                  relation_type: 'dependsOn',
                },
              },
              {
                kind: 'node',
                properties: {
                  entity_ref: 'component:default/checkout-service',
                  kind: 'component',
                  namespace: 'default',
                  name: 'checkout-service',
                  lifecycle: 'experimental',
                },
              },
              {
                kind: 'edge',
                properties: {
                  source_entity_ref: 'component:default/web-storefront',
                  target_entity_ref: 'component:default/checkout-service',
                  relation_type: 'dependsOn',
                },
              },
              {
                kind: 'node',
                properties: {
                  entity_ref: 'component:default/web-storefront',
                  kind: 'component',
                  namespace: 'default',
                  name: 'web-storefront',
                  lifecycle: 'production',
                },
              },
            ],
          }),
        },
      ],
    ]);

    const service = SpannerGraphService.fromConfig(
      new ConfigReader({
        spannerGraph: {
          instanceId: 'demo-instance',
          databaseId: 'demo-db',
          llm: {
            provider: 'litellm',
            baseUrl: 'http://localhost:4000/v1',
            model: 'gpt-4o-mini',
          },
        },
      }),
      mockServices.logger.mock(),
      { run },
    );

    jest.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                rootEntityRef: 'resource:default/orders-spanner-db',
                direction: 'incoming',
                maxDepth: 3,
                entityKinds: ['component'],
                lifecycle: 'production',
              }),
            },
          },
        ],
      }),
    } as Response);

    const result = await service.executeNaturalQuery(
      'Which production components depend on resource:default/orders-spanner-db?',
    );

    expect(result.matchedNodes).toEqual([
      expect.objectContaining({
        id: 'component:default/web-storefront',
        lifecycle: 'production',
      }),
    ]);
    expect(result.subgraph?.nodes.map(node => node.id)).toEqual([
      'resource:default/orders-spanner-db',
      'component:default/checkout-service',
      'component:default/web-storefront',
    ]);
    expect(result.subgraph?.edges).toHaveLength(2);
  });

  it('recovers canonical mixed-case entity_ref for full refs on zero-row getSubgraph and executeNaturalQuery results', async () => {
    const subgraphDb = {
      run: jest
        .fn()
        // 1. Initial GQL query with lowercased full ref returns no rows.
        .mockResolvedValueOnce([[]])
        // 2. Direct PK lookup with lowercased full ref returns no rows.
        .mockResolvedValueOnce([[]])
        // 3. resolveEntityRefInSpanner({ forceLookup: true }) exact seek returns no rows.
        .mockResolvedValueOnce([[]])
        // 4. Case-insensitive fallback returns canonical mixed-case entity_ref.
        .mockResolvedValueOnce([
          [{ entity_ref: 'resource:default/payment-Redis-Cache' }],
        ])
        // 5. Re-run GQL query with canonical mixed-case entity_ref succeeds.
        .mockResolvedValueOnce([
          [
            {
              toJSON: () => ({
                path: [
                  {
                    kind: 'node',
                    properties: {
                      entity_ref: 'resource:default/payment-Redis-Cache',
                      kind: 'resource',
                      namespace: 'default',
                      name: 'payment-Redis-Cache',
                    },
                  },
                  {
                    kind: 'edge',
                    properties: {
                      source_entity_ref: 'component:default/checkout-service',
                      target_entity_ref: 'resource:default/payment-Redis-Cache',
                      relation_type: 'dependsOn',
                    },
                  },
                  {
                    kind: 'node',
                    properties: {
                      entity_ref: 'component:default/checkout-service',
                      kind: 'component',
                      namespace: 'default',
                      name: 'checkout-service',
                    },
                  },
                ],
              }),
            },
          ],
        ]),
    };

    const subgraphService = new SpannerGraphService(
      {
        instanceId: 'backstage-graph',
        databaseId: 'backstage-catalog',
      },
      mockServices.logger.mock(),
      subgraphDb,
    );

    const recoveredSubgraph = await subgraphService.getSubgraph({
      root: 'resource:default/payment-redis-cache',
      maxDepth: 2,
      direction: 'incoming',
    });
    expect(recoveredSubgraph.rootEntityRef).toBe(
      'resource:default/payment-Redis-Cache',
    );
    expect(recoveredSubgraph.nodes.map(n => n.id)).toEqual(
      expect.arrayContaining([
        'resource:default/payment-Redis-Cache',
        'component:default/checkout-service',
      ]),
    );

    const nlDb = {
      run: jest
        .fn()
        // 1. Initial natural-query GQL with LLM-lowercased full ref returns no rows.
        .mockResolvedValueOnce([[]])
        // 2. forceLookup exact seek returns no rows.
        .mockResolvedValueOnce([[]])
        // 3. Case-insensitive fallback returns canonical mixed-case entity_ref.
        .mockResolvedValueOnce([
          [{ entity_ref: 'system:default/Catalog-Fulfillment' }],
        ])
        // 4. Re-run natural-query GQL returns matching nodes.
        .mockResolvedValueOnce([
          [
            {
              toJSON: () => ({
                target_ref: 'component:default/checkout-service',
                path: [
                  {
                    kind: 'node',
                    properties: {
                      entity_ref: 'system:default/Catalog-Fulfillment',
                      kind: 'system',
                      namespace: 'default',
                      name: 'Catalog-Fulfillment',
                    },
                  },
                  {
                    kind: 'edge',
                    properties: {
                      source_entity_ref: 'component:default/checkout-service',
                      target_entity_ref: 'system:default/Catalog-Fulfillment',
                      relation_type: 'partOf',
                    },
                  },
                  {
                    kind: 'node',
                    properties: {
                      entity_ref: 'component:default/checkout-service',
                      kind: 'component',
                      namespace: 'default',
                      name: 'checkout-service',
                    },
                  },
                ],
              }),
            },
          ],
        ]),
    };

    const nlService = SpannerGraphService.fromConfig(
      new ConfigReader({
        spannerGraph: {
          instanceId: 'demo-instance',
          databaseId: 'demo-db',
          llm: {
            provider: 'litellm',
            baseUrl: 'http://localhost:4000/v1',
            model: 'gpt-4o-mini',
          },
        },
      }),
      mockServices.logger.mock(),
      nlDb,
    );

    jest.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                rootEntityRef: 'system:default/catalog-fulfillment',
                direction: 'incoming',
                maxDepth: 2,
              }),
            },
          },
        ],
      }),
    } as Response);

    const nlResult = await nlService.executeNaturalQuery(
      'What belongs to Catalog-Fulfillment?',
    );
    expect(nlResult.subgraph?.rootEntityRef).toBe(
      'system:default/Catalog-Fulfillment',
    );
    expect(nlResult.matchedNodes).toEqual([
      expect.objectContaining({ id: 'component:default/checkout-service' }),
    ]);
  });
});
