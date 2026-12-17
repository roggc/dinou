/**
 * Revalidates the cache for a specific route path (both its layout segment, if present, and its page).
 * Supports both absolute paths (`"/blog"`) and relative paths (`"./"`, `"../dashboard"`) inside Server Functions.
 * Child routes sharing the layout have their `index.html` lazily re-composed on demand (preserving their cached `page.rsc` payloads) to ensure 0 hydration mismatch.
 * @param path The path of the route to revalidate (e.g. `"/blog"`, `"./"`, or `"../dashboard"`).
 */
export declare function revalidatePath(path: string): Promise<void>;
/**
 * @deprecated The `options` parameter (`{ cascade }` / `"layout"`) is deprecated and ignored since 9.0.3.
 * Zero hydration mismatch is now guaranteed automatically via lazy `index.html` re-composition,
 * and layout-only revalidation should use `revalidateLayout(path)`.
 */
export declare function revalidatePath(
  path: string,
  options?: { cascade?: boolean } | "layout"
): Promise<void>;

/**
 * Revalidates only the page component (`page.rsc`) and its HTML (`index.html`) for a specific route path,
 * composing with the cached layout without re-executing `layout.tsx`.
 * Supports both absolute paths (`"/dashboard/analytics"`) and relative paths (`"./"`, `"../overview"`) inside Server Functions.
 * @param path The path of the page to revalidate (e.g. `"/dashboard/analytics"` or `"./"`).
 */
export declare function revalidatePage(path: string): Promise<void>;

/**
 * Revalidates only the layout shell (`layout.rsc` and `layout.metadata.json`) for a specific route path,
 * without re-rendering child pages. Affected `index.html` files are lazily re-composed on demand.
 * Supports both absolute paths (`"/dashboard"`) and relative paths (`"./"`, `".."`) inside Server Functions.
 * @param path The path of the layout segment to revalidate (e.g. `"/dashboard"` or `"./"`).
 */
export declare function revalidateLayout(path: string): Promise<boolean>;

/**
 * Revalidates all routes, layouts, or cache slots that are associated with the specified cache tag.
 * Layout tags surgically revalidate only the layout shell (`layout.rsc`), while affected `index.html` files
 * are lazily re-composed on demand to ensure 0 hydration mismatch.
 * @param tag The tag string to revalidate (e.g. "blog-posts").
 */
export declare function revalidateTag(tag: string): Promise<void>;
/**
 * @deprecated The `options` parameter (`{ cascade }` / `"layout"`) is deprecated and ignored since 9.0.3.
 * Zero hydration mismatch is now guaranteed automatically via lazy `index.html` re-composition.
 */
export declare function revalidateTag(
  tag: string,
  options?: { cascade?: boolean } | "layout"
): Promise<void>;

import type { ReactNode } from "react";
import type { RequestContextStore } from "./index.js";

export type {
  PPRConfig,
  RouteSegmentConfig,
  PageFunctions,
  LayoutFunctions,
  AllowUndefinedStaticPath,
  ToStaticPathParamValue,
  ToStaticPathParams,
  StaticPathParams,
  StaticPathItem,
  StaticPathsResult,
  DinouEnv,
  RequestContextStore,
  OnRequestContext,
  RewriteOptions,
  DinouRewriteResult,
  EffectiveHostOptions,
  ResponseProxy,
  CookieOptions,
  Query,
  Cookies,
  Headers,
  DinouConfig,
  DinouPlugin,
  ServerHookContext,
  NodeMiddleware,
  NavigationOptions,
  LinkProps,
  PageProps,
  LayoutProps,
  SlotProps,
  ErrorProps,
  NotFoundProps,
  RouteParams,
  LayoutParams,
  LayoutSlots,
  SlotParams,
  ErrorParams,
  DinouRoutePattern,
  DinouLayoutPattern,
  DinouSlotPattern,
  DinouRegisteredSlotPattern,
  DinouErrorPattern,
  DinouNotFoundPattern,
  DinouSegmentPattern,
  DinouRoute,
  DinouLinkTarget,
  DinouNavigableRoutePatternMap,
  DinouNavigableRouteKey,
  DinouDynamicRoutePattern,
  DinouDynamicRouteWithSuffix,
  BuildDirectoryPrefixes,
  ExtractParentDirectories,
  PeelOptionalRouteSegments,
  DinouEffectiveRoutePattern,
  DinouFromSlashRoute,
  DinouFromRoute,
  SplitRouteSegments,
  StripCommonPrefix,
  HasVariableLengthSegment,
  HasDynamicSegment,
  ToDotDotSegments,
  JoinSlash,
  SegmentToTemplate,
  MapSegmentsToTemplate,
  SharesFirstSegment,
  ComputeRelativeCompletionSingle,
  ComputeRelativeAllPatternsSingle,
  ComputeRelativeTemplateSingle,
  DistributeRelativeCompletions,
  DistributeAllRelativePatterns,
  DistributeRelativeTemplates,
  DinouRelativeDynamicPattern,
  DinouRelativeLinkTarget,
  DinouLinkTargetForFrom,
  DinouScopedLinkTarget,
  ScopedLinkTargetForFrom,
  DinouRouter,
  CleanRoutePath,
  ExtractRouteParams,
  ExtractSegmentParam,
  ExtractNavigableRouteParams,
  ExtractNavigableSegmentParam,
  SimplifyParams,
  FallbackRouteParams,
  FallbackNavigableParams,
  FormatPatternKeys,
  FormatOptionalPatternKeys,
  IsUnion,
  LookupSingleSegmentParams,
  LookupSegmentParams,
  ToLinkInputParamValue,
  ToLinkInputParams,
  StripUrlSuffix,
  IsExternalLinkHref,
  IsInternalBracketPattern,
  ValidatedLinkHref,
  HasInvalidBracketPatternForFrom,
  HasInvalidBracketPattern,
  HasBracketPattern,
  UnionToIntersection,
  ResolveSingleLinkParams,
  ResolveLinkParams,
  LinkParamsPropsForFrom,
  LinkParamsProps,
  RouterNavigationArgs,
  RouterRelativeNavigationOptions,
  DinouRouterNavigateFn,
  ScopedRouterNavigationArgs,
  ScopedDinouRouterNavigateFn,
  ScopedUseRouterHook,
  ScopedLinkProps,
  ScopedLinkComponent,
} from "./index.js";

export interface DinouCacheSlotProps {
  id?: string;
  tag?: string;
  tags?: string[];
  revalidate?: number | false;
  children: ReactNode | (() => ReactNode | Promise<ReactNode>);
}

/**
 * DinouCacheSlot: Vertical segmentation primitive (Micro-ISR) for React Server Components.
 * Caches and invalidates component sub-trees inside a page via revalidate and revalidateTag,
 * without re-evaluating the parent page or re-fetching unneeded database queries.
 */
export declare function DinouCacheSlot(props: DinouCacheSlotProps): Promise<ReactNode>;

/**
 * Opts the enclosing `<Suspense>` boundary out of becoming a Dynamic PPR Hole
 * when wrapping an async Server Component on a PPR route (`ppr = true`).
 *
 * Call `noDynamic()` synchronously at the top of your async Server Component
 * (before its first `await`) so Dinou resolves its promise at build time and
 * bakes the rendered output directly into the Static Shell (`shell.html`).
 */
export declare function noDynamic(): void;

/**
 * Gets the current server request context (`req`, `res`, `env`, `ctx`, `cspNonce`) synchronously.
 * Safe to call inside Server Components, `page_functions.ts` / `layout_functions.ts`,
 * `plugin.onRequest`, and `"use server"` Server Functions across all runtimes.
 * @returns The active request context store (with `env` always populated on the server).
 */
export declare function getContext(): RequestContextStore;

// ====================================================================
// STORAGE ADAPTER TYPES (ISR / CACHE)
// ====================================================================

export interface StorageItem {
  content: string;
  metadata?: Record<string, any> | null;
}

export interface MemoryStorageOptions {
  hydrateFromDisk?: boolean;
}

export interface RedisStorageOptions {
  prefix?: string;
  hydrateFromDisk?: boolean;
  /** Per-operation I/O timeout in milliseconds (default: 5000, or `DINOU_STORAGE_TIMEOUT_MS`). Set `0` to disable. */
  timeoutMs?: number;
}

export interface CloudflareKVStorageOptions {
  hydrateFromDisk?: boolean;
  /** Per-operation I/O timeout in milliseconds (default: 5000, or `DINOU_STORAGE_TIMEOUT_MS`). Set `0` to disable. */
  timeoutMs?: number;
}

export interface DenoKVStorageOptions {
  hydrateFromDisk?: boolean;
  /** Per-operation I/O timeout in milliseconds (default: 5000, or `DINOU_STORAGE_TIMEOUT_MS`). Set `0` to disable. */
  timeoutMs?: number;
}

export abstract class StorageAdapter {
  hydrateFromDisk: boolean;
  abstract get(key: string): Promise<StorageItem | null>;
  abstract set(key: string, content: string, metadata?: any): Promise<void>;
  abstract has(key: string): Promise<boolean>;
  abstract delete(key: string): Promise<void>;
  keys?(prefix?: string): Promise<string[]> | string[];
  isDeleted(key: string): boolean;
  isKeyDeleted(key: string): Promise<boolean>;
  markTagInvalidated(tag: string): void;
  markTagInvalidatedAsync(tag: string): Promise<void>;
  getTagInvalidatedAt(tag: string): number;
  getTagInvalidatedAtAsync(tag: string): Promise<number>;
}

export class FileSystemStorage extends StorageAdapter {
  baseDir: string;
  constructor(baseDir?: string);
  get(key: string): Promise<StorageItem | null>;
  set(key: string, content: string, metadata?: any): Promise<void>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  keys(prefix?: string): Promise<string[]>;
}

export class CloudflareKVStorage extends StorageAdapter {
  timeoutMs: number;
  constructor(kvNamespace: any, options?: CloudflareKVStorageOptions);
  get(key: string): Promise<StorageItem | null>;
  set(key: string, content: string, metadata?: any): Promise<void>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  keys(prefix?: string): Promise<string[]>;
}

export class DenoKVStorage extends StorageAdapter {
  timeoutMs: number;
  constructor(kvInstance?: any, options?: DenoKVStorageOptions);
  get(key: string): Promise<StorageItem | null>;
  set(key: string, content: string, metadata?: any): Promise<void>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  keys(prefix?: string): Promise<string[]>;
}

export class MemoryStorage extends StorageAdapter {
  constructor(options?: MemoryStorageOptions);
  get(key: string): Promise<StorageItem | null>;
  set(key: string, content: string, metadata?: any): Promise<void>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  keys(prefix?: string): string[];
}

export class RedisStorage extends StorageAdapter {
  prefix: string;
  timeoutMs: number;
  constructor(redisClient: any, prefixOrOptions?: string | RedisStorageOptions);
  get(key: string): Promise<StorageItem | null>;
  set(key: string, content: string, metadata?: any): Promise<void>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  keys(prefix?: string): Promise<string[]>;
}

export function getStorageAdapter(): StorageAdapter;
export function setStorageAdapter(adapter: StorageAdapter): void;
export declare function getEffectiveHost(
  request: Request | null | undefined,
  context?: RequestContextStore,
  options?: import("./index.js").EffectiveHostOptions
): string;
