import { staticSiteHost } from "jive-resource-provider-static-site-host";

type StaticSiteHostProvider = {
  readonly kind: typeof staticSiteHost.kind;
  readonly resourceTypes: {
    readonly site: typeof staticSiteHost.resourceTypes.site & {
      readonly pinnedPermissions: ReadonlyArray<never>;
      readonly events: Readonly<Record<never, never>>;
    };
  };
};

/**
 * Adapts `jive-resource-provider-static-site-host@0.3.0` (built before `jive-abstract-resource-provider@0.14.0` added
 * `pinnedPermissions` and `events`) to the `jive-abstract-connector@0.29.0` provider contract.
 */
export const staticSiteHostProvider: StaticSiteHostProvider = {
  ...staticSiteHost,
  resourceTypes: {
    site: {
      ...staticSiteHost.resourceTypes.site,
      pinnedPermissions: [],
      events: {},
    },
  },
};
