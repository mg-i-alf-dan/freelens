/**
 * Copyright (c) Freelens Authors. All rights reserved.
 * Copyright (c) OpenLens Authors. All rights reserved.
 * Licensed under MIT License. See LICENSE in root directory for more information.
 */

import { CoreV1Api } from "@kubernetes/client-node";

import type { Logger } from "@freelensapp/logger";
import type { PrometheusProvider, PrometheusService } from "@freelensapp/prometheus";

import type { IComputedValue } from "mobx";

import type { Cluster } from "../../../common/cluster/cluster";
import type { ClusterPrometheusPreferences } from "../../../common/cluster-types";
import type { GetPrometheusProviderByKind } from "../../prometheus/get-by-kind.injectable";
import type { LoadProxyKubeconfig } from "../load-proxy-kubeconfig.injectable";

export interface PrometheusDetails {
  prometheusPath: string;
  provider: PrometheusProvider;
  /**
   * The options the provider found with the service, to add to the options of every query.
   */
  queryOpts?: Record<string, string>;
}

interface PrometheusServicePreferences {
  namespace: string;
  service: string;
  port: number;
  prefix: string;
  https?: boolean;
}

interface Dependencies {
  readonly prometheusProviders: IComputedValue<PrometheusProvider[]>;
  readonly logger: Logger;
  getPrometheusProviderByKind: GetPrometheusProviderByKind;
  loadProxyKubeconfig: LoadProxyKubeconfig;
}

export interface ClusterPrometheusHandler {
  setupPrometheus(preferences?: ClusterPrometheusPreferences): void;
  getPrometheusDetails(): Promise<PrometheusDetails>;

  /**
   * Drops the service found last, so that the next request looks for it again: for when the queries sent to it all
   * failed, as they do once the service has moved.
   */
  forgetPrometheusService(): void;
}

/**
 * How long a service that was found is used before it is looked for again. Looking for it lists the services of
 * every namespace once per selector of every candidate provider, and the views ask for metrics several times a
 * minute.
 */
export const prometheusServiceTtlMs = 5 * 60 * 1000;

// Build the Kubernetes service-proxy path. If HTTPS is requested, use the
// "https:" prefix before the service name per K8s API conventions.
const ensurePrometheusPath = (service: PrometheusService, useHttps?: boolean) =>
  `${service.namespace}/services/${useHttps ? "https:" : ""}${service.service}:${service.port}`;

/**
 * Auto Detect takes the first provider that found a service, so the fallback providers go last. The sort is stable:
 * the other providers keep the order of their registration.
 */
export const sortForAutoDetection = (providers: PrometheusProvider[]): PrometheusProvider[] =>
  providers.toSorted((left, right) => Number(Boolean(left.isFallback)) - Number(Boolean(right.isFallback)));

export const createClusterPrometheusHandler = (...args: [Dependencies, Cluster]): ClusterPrometheusHandler => {
  const [deps, cluster] = args;
  const { getPrometheusProviderByKind, loadProxyKubeconfig, logger, prometheusProviders } = deps;

  let prometheusProvider: string | undefined = undefined;
  let prometheus: PrometheusServicePreferences | undefined = undefined;

  const setupPrometheus: ClusterPrometheusHandler["setupPrometheus"] = (preferences = {}) => {
    prometheusProvider = preferences.prometheusProvider?.type;
    prometheus = preferences.prometheus;
  };

  const ensurePrometheusProvider = (service: PrometheusService) => {
    if (!prometheusProvider) {
      logger.info(`[CONTEXT-HANDLER]: using ${service.kind} as prometheus provider for clusterId=${cluster.id}`);
      prometheusProvider = service.kind;
    }

    return getPrometheusProviderByKind(prometheusProvider);
  };

  const listPotentialProviders = () => {
    if (prometheusProvider) {
      const provider = getPrometheusProviderByKind(prometheusProvider);

      if (provider) {
        return [provider];
      }
    }

    return sortForAutoDetection(prometheusProviders.get());
  };

  /**
   * The service found last, with the preferences it was found for. Requests that arrive while it is being looked
   * for share the search.
   */
  let found: { preferences: string; foundAt: number; service: Promise<PrometheusService> } | undefined;

  const preferencesOfService = () =>
    JSON.stringify([cluster.preferences.prometheusProvider?.type ?? null, cluster.preferences.prometheus ?? null]);

  const getPrometheusService = (): Promise<PrometheusService> => {
    const preferences = preferencesOfService();
    const now = Date.now();

    if (found && found.preferences === preferences && now - found.foundAt < prometheusServiceTtlMs) {
      return found.service;
    }

    const service = findPrometheusService();
    const current = { preferences, foundAt: now, service };

    found = current;
    // A search that failed is not kept: the next request looks again.
    service.catch(() => {
      if (found === current) {
        found = undefined;
      }
    });

    return service;
  };

  const findPrometheusService = async (): Promise<PrometheusService> => {
    setupPrometheus(cluster.preferences);

    if (prometheus && prometheusProvider) {
      return {
        kind: prometheusProvider,
        namespace: prometheus.namespace,
        service: prometheus.service,
        port: prometheus.port,
      };
    }

    const providers = listPotentialProviders();
    const proxyConfig = await loadProxyKubeconfig();
    const apiClient = proxyConfig.makeApiClient(CoreV1Api);
    const potentialServices = await Promise.allSettled(
      providers.map((provider) => provider.getPrometheusService(apiClient)),
    );
    const errors = [];

    for (const res of potentialServices) {
      switch (res.status) {
        case "rejected":
          errors.push(res.reason);
          break;

        case "fulfilled":
          if (res.value) {
            return res.value;
          }
      }
    }

    throw new Error("No Prometheus service found", { cause: errors });
  };

  const getPrometheusDetails: ClusterPrometheusHandler["getPrometheusDetails"] = async () => {
    const service = await getPrometheusService();
    const prometheusPath = ensurePrometheusPath(service, prometheus?.https);
    const provider = ensurePrometheusProvider(service);

    return { prometheusPath, provider, queryOpts: service.queryOpts };
  };

  setupPrometheus(cluster.preferences);

  return {
    setupPrometheus,
    getPrometheusDetails,
    forgetPrometheusService: () => {
      found = undefined;
    },
  };
};
