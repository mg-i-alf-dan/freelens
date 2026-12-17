/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

import { httpPortOf } from "@freelensapp/prometheus";
import thanosPrometheusProviderInjectable from "@freelensapp/prometheus/src/thanos-provider.injectable";
import { createContainer } from "@ogre-tools/injectable";
import { beforeEach, describe, expect, it } from "vitest";

import type { PrometheusProvider } from "@freelensapp/prometheus";

import type { CoreV1Api } from "@kubernetes/client-node";

const clusterMetricNames = [
  "memoryUsage",
  "workloadMemoryUsage",
  "memoryRequests",
  "memoryLimits",
  "memoryCapacity",
  "memoryAllocatableCapacity",
  "cpuUsage",
  "cpuRequests",
  "cpuLimits",
  "cpuCapacity",
  "cpuAllocatableCapacity",
  "podUsage",
  "podCapacity",
  "podAllocatableCapacity",
  "fsSize",
  "fsUsage",
];

// The queries the Thanos provider writes itself; the others come from the Helm provider.
const thanosMetricNames = ["memoryUsage", "workloadMemoryUsage", "cpuUsage", "fsSize", "fsUsage", "podUsage"];

describe("thanos prometheus provider, cluster category", () => {
  let thanos: PrometheusProvider;

  const queryOf = (opts: Record<string, string>, metricName: string): string => {
    const query = thanos.getQuery(opts, metricName);

    if (query === undefined) {
      throw new Error(`thanos has no query for ${metricName}`);
    }

    return query;
  };

  beforeEach(() => {
    const di = createContainer("thanos-provider-test");

    di.register(thanosPrometheusProviderInjectable);
    thanos = di.inject(thanosPrometheusProviderInjectable);
  });

  describe("given a list of node names", () => {
    const opts = { category: "cluster", nodes: "worker-1|worker-2", mountpoints: "/" };

    it.each(clusterMetricNames)("filters %s by the node or instance label", (metricName) => {
      const query = queryOf(opts, metricName);

      expect(query).toMatch(/(node|instance)=~"worker-1\|worker-2"/);
    });

    it.each(thanosMetricNames)("aggregates %s into a single series", (metricName) => {
      expect(queryOf(opts, metricName)).not.toMatch(/\bby\s*\(/);
    });
  });

  describe("given no node names", () => {
    const opts = { category: "cluster", mountpoints: "/" };

    it.each(clusterMetricNames)("does not filter %s by node at all", (metricName) => {
      const query = queryOf(opts, metricName);

      expect(query).not.toMatch(/(node|kubernetes_node|instance)=~/);
      expect(query).not.toContain("undefined");
    });

    it.each(clusterMetricNames)("produces a query with balanced braces for %s", (metricName) => {
      const query = queryOf(opts, metricName);

      expect(query.split("{").length).toBe(query.split("}").length);
      expect(query).not.toContain("{,");
      expect(query).not.toContain("{}");
    });

    it.each(thanosMetricNames)("aggregates %s into a single series", (metricName) => {
      expect(queryOf(opts, metricName)).not.toMatch(/\bby\s*\(/);
    });
  });

  it("keeps the mountpoint filter on the filesystem metrics", () => {
    const opts = { category: "cluster", mountpoints: "/" };

    expect(queryOf(opts, "fsSize")).toContain(`mountpoint=~"/"`);
    expect(queryOf(opts, "fsUsage")).toContain(`mountpoint=~"/"`);
  });
});

describe("thanos prometheus provider, service", () => {
  let thanos: PrometheusProvider;

  beforeEach(() => {
    const di = createContainer("thanos-provider-service-test");

    di.register(thanosPrometheusProviderInjectable);
    thanos = di.inject(thanosPrometheusProviderInjectable);
  });

  it("uses the HTTP port of a Thanos Query service that lists its gRPC port first", async () => {
    const client = {
      listServiceForAllNamespaces: async () => ({
        items: [
          {
            metadata: { namespace: "monitoring", name: "thanos-query" },
            spec: {
              ports: [
                { name: "grpc", port: 10901 },
                { name: "http", port: 9090 },
              ],
            },
          },
        ],
      }),
    } as unknown as CoreV1Api;

    await expect(thanos.getPrometheusService(client)).resolves.toEqual({
      kind: "thanos",
      namespace: "monitoring",
      service: "thanos-query",
      port: 9090,
    });
  });
});

describe("the HTTP port of a service", () => {
  it.each([
    [
      "the port named http",
      [
        { name: "grpc", port: 10901 },
        { name: "http", port: 10902 },
      ],
      10902,
    ],
    [
      "the port named web",
      [
        { name: "grpc", port: 10901 },
        { name: "web", port: 9090 },
      ],
      9090,
    ],
    [
      "the first port not named for gRPC",
      [
        { name: "grpc", port: 10901 },
        { name: "query", port: 9091 },
      ],
      9091,
    ],
    ["the first port when none has a name", [{ port: 9090 }, { port: 10901 }], 9090],
    ["the first port when every one is named for gRPC", [{ name: "grpc", port: 10901 }], 10901],
  ])("is %s", (_name, ports, port) => {
    expect(httpPortOf(ports)).toBe(port);
  });
});
