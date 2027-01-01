/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as connection from "../connection.js";
import type * as connector from "../connector.js";
import type * as deviceSignIn from "../deviceSignIn.js";
import type * as events from "../events.js";
import type * as github_answers from "../github/answers.js";
import type * as github_appAuth from "../github/appAuth.js";
import type * as github_checkRuns from "../github/checkRuns.js";
import type * as github_conversations from "../github/conversations.js";
import type * as github_credential from "../github/credential.js";
import type * as github_failure from "../github/failure.js";
import type * as github_http_impl from "../github/http/impl.js";
import type * as github_http_interface from "../github/http/interface.js";
import type * as github_issue from "../github/issue.js";
import type * as github_names from "../github/names.js";
import type * as github_orgSshKey from "../github/orgSshKey.js";
import type * as github_organizations from "../github/organizations.js";
import type * as github_pages from "../github/pages.js";
import type * as github_pages_client from "../github/pages/client.js";
import type * as github_pages_files from "../github/pages/files.js";
import type * as github_pages_provider from "../github/pages/provider.js";
import type * as github_pages_publishing from "../github/pages/publishing.js";
import type * as github_pages_sites from "../github/pages/sites.js";
import type * as github_protection from "../github/protection.js";
import type * as github_pullRequests from "../github/pullRequests.js";
import type * as github_reactions from "../github/reactions.js";
import type * as github_replyKey from "../github/replyKey.js";
import type * as github_repositories from "../github/repositories.js";
import type * as github_signIn from "../github/signIn.js";
import type * as github_sourceCommit from "../github/sourceCommit.js";
import type * as github_system from "../github/system.js";
import type * as github_webhooks from "../github/webhooks.js";
import type * as organizations from "../organizations.js";
import type * as pendingSshKeySetup from "../pendingSshKeySetup.js";
import type * as pullRequests from "../pullRequests.js";
import type * as repositories from "../repositories.js";
import type * as sites from "../sites.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";
import { anyApi, componentsGeneric } from "convex/server";

const fullApi: ApiFromModules<{
  connection: typeof connection;
  connector: typeof connector;
  deviceSignIn: typeof deviceSignIn;
  events: typeof events;
  "github/answers": typeof github_answers;
  "github/appAuth": typeof github_appAuth;
  "github/checkRuns": typeof github_checkRuns;
  "github/conversations": typeof github_conversations;
  "github/credential": typeof github_credential;
  "github/failure": typeof github_failure;
  "github/http/impl": typeof github_http_impl;
  "github/http/interface": typeof github_http_interface;
  "github/issue": typeof github_issue;
  "github/names": typeof github_names;
  "github/orgSshKey": typeof github_orgSshKey;
  "github/organizations": typeof github_organizations;
  "github/pages": typeof github_pages;
  "github/pages/client": typeof github_pages_client;
  "github/pages/files": typeof github_pages_files;
  "github/pages/provider": typeof github_pages_provider;
  "github/pages/publishing": typeof github_pages_publishing;
  "github/pages/sites": typeof github_pages_sites;
  "github/protection": typeof github_protection;
  "github/pullRequests": typeof github_pullRequests;
  "github/reactions": typeof github_reactions;
  "github/replyKey": typeof github_replyKey;
  "github/repositories": typeof github_repositories;
  "github/signIn": typeof github_signIn;
  "github/sourceCommit": typeof github_sourceCommit;
  "github/system": typeof github_system;
  "github/webhooks": typeof github_webhooks;
  organizations: typeof organizations;
  pendingSshKeySetup: typeof pendingSshKeySetup;
  pullRequests: typeof pullRequests;
  repositories: typeof repositories;
  sites: typeof sites;
}> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
> = anyApi as any;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
> = anyApi as any;

export const components = componentsGeneric() as unknown as {};
