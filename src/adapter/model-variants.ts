/**
 * Model-variant helpers (adapter-local, pure): splitting a
 * `provider/model#variant` ref, deciding from the host model catalog
 * whether a configured variant is supported, and recognising the host's
 * variant-rejection errors.
 *
 * A bare ref (`provider/model`, no `#variant` suffix) is the host default
 * — there is no literal `#auto` special case in the host schema (the
 * variant id is an opaque branded string), and a variant-less model would
 * reject `#auto` too.
 *
 * Catalog rule: the supported-variant map only carries entries for models
 * whose catalog entry actually carried a `variants` field (an empty array
 * is authoritative: the model supports NO variants). For a catalog-known
 * model, an unsupported requested variant rewrites to the nearest LOWER
 * supported variant on the canonical ladder (e.g. `max` -> `xhigh`), and
 * only when no lower ladder variant is supported — or the requested variant
 * is off the ladder — to the bare host-default ref. A model missing from
 * the map — unknown model, field absent, or the whole catalog unavailable
 * — is a catalog miss and fail-open: its configured variant is kept
 * untouched (the reactive backstop in dispatch.ts/plugin.ts then covers a
 * host rejection, stripping to bare).
 */

/**
 * Canonical variant ladder. Host-defined variant ids are opaque branded
 * strings with no ordering metadata in the host schema, so the ladder order
 * is hardcoded here; ids off this list cannot be ranked and fall to the
 * bare ref.
 */
const VARIANT_LADDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Split a `provider/model#variant` ref at the first `#`. */
function splitVariantRef(ref: string): { bare: string; variant?: string } {
  const hash = ref.indexOf('#');
  if (hash < 0) return { bare: ref };
  const variant = ref.slice(hash + 1);
  return variant === '' ? { bare: ref.slice(0, hash) } : { bare: ref.slice(0, hash), variant };
}

/** The bare `provider/model` ref: the `#variant` suffix (if any) dropped to the host default. */
export function stripVariantSuffix(ref: string): string {
  return splitVariantRef(ref).bare;
}

/** True when the ref carries a non-empty `#variant` suffix. */
function hasVariantSuffix(ref: string | null | undefined): boolean {
  return typeof ref === 'string' && splitVariantRef(ref).variant !== undefined;
}

/**
 * Apply the runtime strip-set: a full ref the host has already rejected
 * for its variant rewrites to the bare ref; anything else passes through.
 */
export function applyVariantStripSet<T extends string>(
  ref: T,
  strippedRefs: ReadonlySet<string> | undefined,
): string {
  if (!strippedRefs || !strippedRefs.has(ref)) return ref;
  return stripVariantSuffix(ref);
}

/**
 * Nearest lower supported ladder variant below the requested `variant`
 * (skipping unsupported rungs and refs rejected at runtime), or `undefined`
 * when the requested variant is off the ladder or no lower rung is usable.
 */
function lowerSupportedVariant(
  bare: string,
  variant: string,
  supported: ReadonlySet<string>,
  strippedRefs?: ReadonlySet<string>,
): string | undefined {
  const index = (VARIANT_LADDER as readonly string[]).indexOf(variant);
  if (index < 0) return undefined;
  for (let i = index - 1; i >= 0; i -= 1) {
    const candidate = VARIANT_LADDER[i];
    if (candidate === undefined) continue;
    if (!supported.has(candidate)) continue;
    if (strippedRefs?.has(`${bare}#${candidate}`)) continue;
    return candidate;
  }
  return undefined;
}

/**
 * Rewrite an unsupported `#variant` suffix, returning a ref the host model
 * catalog supports. Rules: a ref in the runtime strip-set always drops to
 * the bare ref; a catalog-known model (present in `supportedVariants`,
 * empty set included) keeps a supported variant, demotes an unsupported one
 * to the nearest lower supported ladder variant (e.g. `max` -> `xhigh`),
 * and falls to the bare host-default ref when no lower ladder variant is
 * supported or the variant is off the ladder; a catalog miss (model absent
 * from the map) keeps untouched (fail-open).
 */
export function stripUnsupportedVariant(
  ref: string,
  supportedVariants: ReadonlyMap<string, ReadonlySet<string>> | undefined,
  strippedRefs?: ReadonlySet<string>,
): string {
  const { bare, variant } = splitVariantRef(ref);
  if (variant === undefined) return ref;
  if (strippedRefs?.has(ref)) return bare;
  const supported = supportedVariants?.get(bare);
  if (supported === undefined) return ref;
  if (supported.has(variant)) return ref;
  const lower = lowerSupportedVariant(bare, variant, supported, strippedRefs);
  return lower === undefined ? bare : `${bare}#${lower}`;
}

/** Host wordings for "that variant does not exist on this model". */
const VARIANT_REJECTION =
  /(has no variants?|omit the variant|no such variant|unknown variant|variant .{0,60}(not found|not defined|not supported|does not exist))/i;

/** Best-effort message text from a host error value (mirrors dispatch.errorMessage). */
function variantErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return '';
}

/**
 * True when a message is the host rejecting a model variant the model does
 * not define. When `ref` is given it must carry a `#variant` suffix — a
 * variant rejection is only meaningful (and only actionable: strip to
 * bare) when the bound/current ref actually named a variant. Without a
 * ref this is a pure message test.
 */
function isVariantRejectionMessage(message: string, ref?: string | null): boolean {
  if (!VARIANT_REJECTION.test(message)) return false;
  if (ref === undefined || ref === null) return true;
  return hasVariantSuffix(ref);
}

/**
 * True when `error` is the host rejecting the variant carried by `ref`
 * (see {@link isVariantRejectionMessage}). Deliberately NOT a provider
 * failure: the same model at its bare ref is the retry, so no chain entry
 * is consumed — callers strip to bare instead of advancing the chain.
 */
export function isVariantRejection(error: unknown, ref?: string | null): boolean {
  return isVariantRejectionMessage(variantErrorMessage(error), ref);
}
